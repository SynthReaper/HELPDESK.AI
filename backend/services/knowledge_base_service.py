"""
Knowledge Base Article Auto-Suggestion Service

Suggests relevant knowledge base articles for ticket resolution and
pre-submission self-service deflection (Issues #3203 & #4189).
"""

import logging
import re
from difflib import SequenceMatcher
from typing import Any, Dict, List, Optional
from uuid import UUID

from backend.services.kb_matcher import kb_matcher_service

logger = logging.getLogger(__name__)

_STEP_PREFIX_RE = re.compile(r"^(?:\d+[.)]|[-*•])\s+")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")
_TOKEN_RE = re.compile(r"[a-z0-9]{2,}")


def extract_steps(content: str, max_steps: int = 6) -> List[str]:
    """
    Parse article content into concise, ordered troubleshooting steps.

    Supports numbered/bulleted lists as well as prose paragraphs.
    """
    if not content or not content.strip():
        return []

    lines = [line.strip() for line in content.splitlines() if line.strip()]
    list_steps = [
        _STEP_PREFIX_RE.sub("", line).strip()
        for line in lines
        if _STEP_PREFIX_RE.match(line)
    ]
    if len(list_steps) >= 2:
        return list_steps[:max_steps]

    sentences = [
        s.strip()
        for s in _SENTENCE_SPLIT_RE.split(content.strip())
        if len(s.strip()) > 10
    ]
    return sentences[:max_steps]


def _is_valid_uuid(value: Optional[str]) -> bool:
    if not value:
        return False
    try:
        UUID(str(value))
        return True
    except (ValueError, TypeError):
        return False


class KnowledgeBaseService:
    """
    Service for suggesting relevant knowledge base articles.

    Combines fast TF-IDF matching (kb_matcher_service) for sub-50ms
    pre-submission deflection with Supabase published KB articles.
    """

    def __init__(self, supabase_client=None):
        self.supabase = supabase_client
        self.similarity_threshold = 0.25

    def suggest_articles_for_query(
        self,
        query: str,
        limit: int = 3,
        company_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """
        Suggest top KB articles for a raw pre-submission query string.

        Args:
            query: User's typed problem description.
            limit: Maximum number of articles to return (default 3).
            company_id: Authenticated user's tenant ID.

        Returns:
            Ranked list of KB suggestions with step-by-step guides.
        """
        cleaned_query = (query or "").strip()
        if len(cleaned_query) < 3:
            return []

        results_by_id: Dict[str, Dict[str, Any]] = {}

        # 1. Fast in-memory TF-IDF matching (<20ms)
        try:
            raw_matches = kb_matcher_service.get_suggestions(
                cleaned_query, top_k=limit
            )
            full_articles_map = self._load_full_local_articles()
            for match in raw_matches:
                article_id = str(match["id"])
                full_content = full_articles_map.get(article_id, {}).get(
                    "content", match.get("snippet", "")
                )
                score = float(match.get("similarity", 0.0))
                results_by_id[article_id] = {
                    "id": article_id,
                    "title": match.get("title", "Troubleshooting Guide"),
                    "snippet": match.get("snippet", ""),
                    "content": full_content,
                    "category": match.get("category", "General"),
                    "tags": full_articles_map.get(article_id, {}).get("tags", []),
                    "relevance_score": round(min(max(score, 0.0), 1.0), 3),
                    "match_reason": self._build_keyword_match_reason(
                        cleaned_query,
                        match.get("title", ""),
                        full_articles_map.get(article_id, {}).get("tags", []),
                    ),
                    "steps": extract_steps(full_content),
                    "source": match.get("type", "kb_article"),
                }
        except Exception as e:
            logger.warning(f"TF-IDF KB matcher fallback triggered: {e}")

        # 2. Merge published Supabase KB articles (tenant-scoped if available)
        if self.supabase:
            try:
                db_matches = self._query_supabase_articles(
                    cleaned_query, limit=limit, company_id=company_id
                )
                for item in db_matches:
                    aid = str(item["id"])
                    if aid not in results_by_id or (
                        item["relevance_score"] > results_by_id[aid]["relevance_score"]
                    ):
                        results_by_id[aid] = item
            except Exception as e:
                logger.warning(f"Supabase KB query skipped: {e}")

        ranked = sorted(
            results_by_id.values(),
            key=lambda x: x.get("relevance_score", 0.0),
            reverse=True,
        )
        return ranked[:limit]

    def _load_full_local_articles(self) -> Dict[str, Dict[str, Any]]:
        """Load full content/tags from local kb_articles.json when available."""
        import json
        import os

        articles_path = kb_matcher_service.articles_file
        if not articles_path or not os.path.exists(articles_path):
            return {}
        try:
            with open(articles_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            return {str(a["id"]): a for a in data if "id" in a}
        except Exception:
            return {}

    def _query_supabase_articles(
        self,
        query: str,
        limit: int = 3,
        company_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """Score published Supabase KB articles using token overlap + title similarity."""
        qb = (
            self.supabase.table("knowledge_base_articles")
            .select("id, title, content, category, tags, created_at, views")
            .eq("status", "published")
        )
        if company_id:
            qb = qb.or_(f"company_id.eq.{company_id},company_id.is.null")
        else:
            qb = qb.is_("company_id", "null")

        # Paginate published tenant-eligible articles so matches beyond row 100
        # (including tag-only matches) are all evaluated.
        articles: List[Dict[str, Any]] = []
        page_size = 200
        max_rows = 1000
        for offset in range(0, max_rows, page_size):
            page_result = (
                qb.order("views", desc=True)
                .range(offset, offset + page_size - 1)
                .execute()
            )
            page_data = page_result.data or []
            articles.extend(page_data)
            if len(page_data) < page_size:
                break

        scored: List[Dict[str, Any]] = []

        for article in articles:
            title = article.get("title", "")
            content = article.get("content", "")
            tags = article.get("tags") or []
            score = self._calculate_query_relevance(query, title, content, tags)
            if score >= self.similarity_threshold:
                snippet = (content[:220] + "...") if len(content) > 220 else content
                scored.append(
                    {
                        "id": str(article["id"]),
                        "title": title,
                        "snippet": snippet,
                        "content": content,
                        "category": article.get("category", "General"),
                        "tags": tags,
                        "relevance_score": round(score, 3),
                        "match_reason": self._build_keyword_match_reason(
                            query, title, tags
                        ),
                        "steps": extract_steps(content),
                        "source": "supabase_kb",
                    }
                )

        scored.sort(key=lambda x: x["relevance_score"], reverse=True)
        return scored[:limit]

    def _calculate_query_relevance(
        self, query: str, title: str, content: str, tags: List[str]
    ) -> float:
        """
        Compute relevance between a short user query and a KB article.

        Combines token recall against title/tags/content with title SequenceMatcher
        so short queries like 'forgot password' score accurately against long articles.
        """
        query_tokens = set(_TOKEN_RE.findall(query.lower()))
        if not query_tokens:
            return 0.0

        title_tokens = set(_TOKEN_RE.findall((title or "").lower()))
        tag_tokens = set(_TOKEN_RE.findall(" ".join(tags or []).lower()))
        body_tokens = set(_TOKEN_RE.findall((content or "").lower()))

        title_recall = len(query_tokens & title_tokens) / len(query_tokens)
        tag_recall = len(query_tokens & tag_tokens) / len(query_tokens)
        body_recall = len(query_tokens & body_tokens) / len(query_tokens)
        title_seq = SequenceMatcher(None, query.lower(), (title or "").lower()).ratio()

        return min(
            1.0,
            0.40 * title_recall
            + 0.25 * tag_recall
            + 0.20 * body_recall
            + 0.15 * title_seq,
        )

    def _build_keyword_match_reason(
        self, query: str, title: str, tags: List[str]
    ) -> str:
        query_tokens = set(_TOKEN_RE.findall(query.lower()))
        tag_set = {t.lower() for t in (tags or [])}
        matched = sorted(query_tokens & tag_set)
        if matched:
            return f"Matched keywords: {', '.join(matched[:3])}"
        title_tokens = set(_TOKEN_RE.findall((title or "").lower()))
        title_matched = sorted(query_tokens & title_tokens)
        if title_matched:
            return f"Related to: {', '.join(title_matched[:3])}"
        return "Recommended troubleshooting guide"

    def suggest_articles(
        self,
        ticket: Dict[str, Any],
        limit: int = 5,
    ) -> List[Dict[str, Any]]:
        """
        Suggest knowledge base articles relevant to an existing ticket.
        """
        ticket_text = (
            f"{ticket.get('subject', '')} {ticket.get('description', '')}"
        ).strip()
        return self.suggest_articles_for_query(
            query=ticket_text,
            limit=limit,
            company_id=ticket.get("company_id"),
        )

    def _calculate_text_similarity(self, text1: str, text2: str) -> float:
        """Calculate text similarity using token overlap + sequence matching."""
        if not text1 or not text2:
            return 0.0
        tokens1 = set(_TOKEN_RE.findall(text1.lower()))
        tokens2 = set(_TOKEN_RE.findall(text2.lower()))
        overlap = (len(tokens1 & tokens2) / len(tokens1)) if tokens1 else 0.0
        seq = SequenceMatcher(None, text1[:300].lower(), text2[:300].lower()).ratio()
        return max(overlap, seq)

    def _get_match_reason(self, ticket: Dict[str, Any], article: Dict[str, Any]) -> str:
        """Generate human-readable match reason."""
        ticket_category = ticket.get("category", "")
        article_category = article.get("category", "")

        if ticket_category and article_category == ticket_category:
            return f"Same category: {article_category}"

        article_tags = set(article.get("tags") or [])
        if article_tags:
            return f"Related tags: {', '.join(list(article_tags)[:3])}"

        return "Relevant to ticket content"

    def _is_known_local_article(self, article_id: str) -> bool:
        """Return True if article_id exists in local KB or resolved-ticket datasets."""
        if article_id in self._load_full_local_articles():
            return True
        import json
        import os

        resolved_path = kb_matcher_service.resolved_tickets_file
        if resolved_path and os.path.exists(resolved_path):
            try:
                with open(resolved_path, "r", encoding="utf-8") as f:
                    tickets = json.load(f)
                return any(str(t.get("ticket_id")) == article_id for t in tickets)
            except Exception:
                return False
        return False

    def log_suggestion_interaction(
        self,
        ticket_id: Optional[str],
        article_id: str,
        interaction_type: str,
        company_id: Optional[str],
        user_id: Optional[str] = None,
        query_text: Optional[str] = None,
    ) -> bool:
        """Log when users interact with KB suggestions (including pre-submission deflections)."""
        if not self.supabase:
            return False

        try:
            article_id_str = str(article_id)
            article_visible_in_db = False

            if _is_valid_uuid(article_id_str):
                article_res = (
                    self.supabase.table("knowledge_base_articles")
                    .select("id, company_id, status")
                    .eq("id", article_id_str)
                    .limit(1)
                    .execute()
                )
                article_rows = article_res.data or []
                if article_rows:
                    article_row = article_rows[0]
                    article_company = article_row.get("company_id")
                    if article_row.get("status") != "published" or (
                        article_company is not None and article_company != company_id
                    ):
                        return False
                    article_visible_in_db = True
                elif not self._is_known_local_article(article_id_str):
                    return False
            elif not self._is_known_local_article(article_id_str):
                return False

            log_data: Dict[str, Any] = {
                "ticket_id": ticket_id,
                "article_id": article_id_str,
                "interaction_type": interaction_type,
                "company_id": company_id,
                "is_pre_submission": ticket_id is None,
            }
            if user_id:
                log_data["user_id"] = user_id
            if query_text:
                log_data["query_text"] = query_text.strip()[:500]

            self.supabase.table("kb_suggestion_interactions").insert(log_data).execute()

            if interaction_type == "viewed" and article_visible_in_db:
                self.supabase.rpc(
                    "increment_kb_article_views", {"article_uuid": article_id_str}
                ).execute()

            return True
        except Exception as e:
            logger.error(f"Error logging suggestion interaction: {e}", exc_info=True)
            return False

    def get_suggested_articles_for_category(
        self,
        category: str,
        limit: int = 10,
        company_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """Get popular KB articles for a category, scoped to the caller's tenant."""
        if not self.supabase:
            return []

        try:
            qb = (
                self.supabase.table("knowledge_base_articles")
                .select("id, title, category, tags, views")
                .eq("category", category)
                .eq("status", "published")
            )
            if company_id:
                qb = qb.or_(f"company_id.eq.{company_id},company_id.is.null")
            else:
                qb = qb.is_("company_id", "null")

            result = qb.order("views", desc=True).limit(limit).execute()
            return result.data or []
        except Exception as e:
            logger.error(f"Error getting articles for category: {e}")
            return []


def create_kb_service(supabase_client=None) -> KnowledgeBaseService:
    """Factory function to create KB service."""
    return KnowledgeBaseService(supabase_client)
