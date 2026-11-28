"""
Knowledge Base API Router

Provides endpoints for pre-submission KB deflection, ticket KB suggestions,
and self-service feedback tracking.
"""

import logging
import time
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from backend.auth.tenant_middleware import security_manager
from backend.database import supabase
from backend.services.knowledge_base_service import create_kb_service

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/knowledge-base", tags=["Knowledge Base"])


class PreSubmissionSuggestRequest(BaseModel):
    """Request model for POST pre-submission KB suggestions."""

    query: str = Field(..., min_length=3, max_length=500)
    limit: int = Field(default=3, ge=1, le=10)


class SuggestionFeedbackRequest(BaseModel):
    """Request model for KB suggestion feedback (ticketed or pre-submission)."""

    ticket_id: Optional[str] = Field(default=None, max_length=128)
    article_id: str = Field(..., min_length=1, max_length=128)
    feedback: Literal["helpful", "not_helpful", "viewed", "deflected"]
    query_text: Optional[str] = Field(default=None, max_length=500)


@router.get("/articles/suggest")
async def suggest_articles_pre_submission(
    q: str = Query(..., min_length=3, max_length=500, description="Issue description text"),
    limit: int = Query(3, ge=1, le=10),
    user: dict = Depends(security_manager.get_current_user_profile),
):
    """
    Get top matching KB solutions in real time before a ticket is created.
    """
    start = time.perf_counter()
    try:
        company_id = user.get("company_id")
        kb_service = create_kb_service(supabase)
        suggestions = await run_in_threadpool(
            kb_service.suggest_articles_for_query,
            query=q,
            limit=limit,
            company_id=company_id,
        )
        elapsed_ms = round((time.perf_counter() - start) * 1000, 2)
        return {
            "query": q,
            "suggestion_count": len(suggestions),
            "articles": suggestions,
            "latency_ms": elapsed_ms,
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error in pre-submission KB suggest: {e}", exc_info=True)
        raise HTTPException(
            status_code=500,
            detail="Failed to retrieve knowledge base suggestions.",
        )


@router.post("/articles/suggest")
async def suggest_articles_pre_submission_post(
    request: PreSubmissionSuggestRequest,
    user: dict = Depends(security_manager.get_current_user_profile),
):
    """POST variant for pre-submission KB suggestions with longer query text."""
    return await suggest_articles_pre_submission(
        q=request.query,
        limit=request.limit,
        user=user,
    )


@router.get("/articles/suggest/{ticket_id}")
async def suggest_articles(
    ticket_id: str,
    limit: int = Query(5, ge=1, le=20),
    user: dict = Depends(security_manager.get_current_user_profile),
):
    """Get suggested knowledge base articles for an existing ticket."""
    try:
        security_manager.verify_resource_ownership("tickets", ticket_id, user)

        if not supabase:
            raise HTTPException(status_code=503, detail="Database not available")

        ticket_result = await run_in_threadpool(
            lambda: supabase.table("tickets").select("*").eq("id", ticket_id).single().execute()
        )
        ticket = ticket_result.data

        if not ticket:
            raise HTTPException(status_code=404, detail="Ticket not found")

        kb_service = create_kb_service(supabase)
        suggestions = await run_in_threadpool(kb_service.suggest_articles, ticket, limit)

        return {
            "ticket_id": ticket_id,
            "suggestion_count": len(suggestions),
            "articles": suggestions,
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error suggesting articles: {e}", exc_info=True)
        raise HTTPException(
            status_code=500,
            detail="Failed to retrieve knowledge base suggestions.",
        )


@router.post("/articles/feedback")
async def submit_kb_feedback(
    request: SuggestionFeedbackRequest,
    user: dict = Depends(security_manager.get_current_user_profile),
):
    """
    Submit feedback on a KB article suggestion.

    When ticket_id is omitted (None), logs a pre-submission self-service
    interaction/deflection without creating a ticket row.
    """
    try:
        if request.ticket_id:
            security_manager.verify_resource_ownership("tickets", request.ticket_id, user)

        company_id = user.get("company_id")
        user_id = user.get("id")

        kb_service = create_kb_service(supabase)
        recorded = await run_in_threadpool(
            kb_service.log_suggestion_interaction,
            ticket_id=request.ticket_id,
            article_id=request.article_id,
            interaction_type=request.feedback,
            company_id=company_id,
            user_id=user_id,
            query_text=request.query_text,
        )

        return {
            "success": True,
            "feedback_recorded": recorded,
            "deflected": request.feedback == "deflected" and request.ticket_id is None,
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error recording KB feedback: {e}", exc_info=True)
        raise HTTPException(
            status_code=500,
            detail="Failed to record knowledge base feedback.",
        )


@router.get("/categories/{category}")
async def get_category_articles(
    category: str,
    limit: int = Query(10, ge=1, le=50),
    user: dict = Depends(security_manager.get_current_user_profile),
):
    """Get popular articles for a category."""
    try:
        company_id = user.get("company_id")
        kb_service = create_kb_service(supabase)
        articles = await run_in_threadpool(
            kb_service.get_suggested_articles_for_category,
            category=category,
            limit=limit,
            company_id=company_id,
        )

        return {
            "category": category,
            "article_count": len(articles),
            "articles": articles,
        }

    except Exception as e:
        logger.error(f"Error getting category articles: {e}", exc_info=True)
        raise HTTPException(
            status_code=500,
            detail="Failed to retrieve category articles.",
        )
