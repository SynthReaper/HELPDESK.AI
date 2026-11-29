"""
Tests for pre-submission KB deflection endpoints and service (Issue #4189).
"""

import os

os.environ.setdefault("ALLOW_DEGRADED_STARTUP", "true")

from unittest.mock import MagicMock, patch

import httpx
import pytest
from fastapi import FastAPI

from backend.auth.tenant_middleware import security_manager
from backend.routers.knowledge_base import router
from backend.services.knowledge_base_service import extract_steps


def _build_test_app(mock_user=None):
    app = FastAPI()
    app.include_router(router)
    if mock_user is not None:
        app.dependency_overrides[security_manager.get_current_user_profile] = (
            lambda: mock_user
        )
    return app


def test_extract_steps_parses_numbered_and_prose_content():
    numbered = "1. Open settings.\n2. Clear saved credentials.\n3. Reconnect VPN."
    assert extract_steps(numbered) == [
        "Open settings.",
        "Clear saved credentials.",
        "Reconnect VPN.",
    ]

    prose = (
        "Go to the SSO login page and select Forgot Password. "
        "Verify your identity via your registered email or phone. "
        "Allow a few minutes for the change to sync."
    )
    steps = extract_steps(prose)
    assert len(steps) == 3
    assert "Forgot Password" in steps[0]


@pytest.mark.asyncio
async def test_pre_submission_suggest_requires_authentication():
    app = _build_test_app(mock_user=None)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get(
            "/api/knowledge-base/articles/suggest", params={"q": "forgot password"}
        )
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_pre_submission_suggest_validates_min_length():
    app = _build_test_app(mock_user={"id": "u-1", "company_id": "c-1", "role": "user"})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get(
            "/api/knowledge-base/articles/suggest", params={"q": "hi"}
        )
    assert response.status_code == 422


@pytest.mark.asyncio
async def test_pre_submission_suggest_returns_top_3_with_steps_and_low_latency():
    app = _build_test_app(mock_user={"id": "u-1", "company_id": "c-1", "role": "user"})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        with patch("backend.routers.knowledge_base.supabase", None):
            response = await client.get(
                "/api/knowledge-base/articles/suggest",
                params={"q": "forgot password reset lockout", "limit": 3},
            )

    assert response.status_code == 200
    data = response.json()
    assert data["suggestion_count"] <= 3
    assert len(data["articles"]) >= 1
    assert data["latency_ms"] < 500
    top_article = data["articles"][0]
    assert "id" in top_article
    assert "title" in top_article
    assert isinstance(top_article["steps"], list)
    assert len(top_article["steps"]) >= 1


@pytest.mark.asyncio
async def test_pre_submission_suggest_post_endpoint():
    app = _build_test_app(mock_user={"id": "u-1", "company_id": "c-1", "role": "user"})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        with patch("backend.routers.knowledge_base.supabase", None):
            response = await client.post(
                "/api/knowledge-base/articles/suggest",
                json={"query": "vpn authentication error 401", "limit": 3},
            )

    assert response.status_code == 200
    data = response.json()
    assert data["suggestion_count"] >= 1
    assert any("VPN" in a["title"] for a in data["articles"])


@pytest.mark.asyncio
async def test_feedback_logs_deflection_without_ticket_id():
    app = _build_test_app(mock_user={"id": "u-1", "company_id": "c-1", "role": "user"})

    mock_sb = MagicMock()
    mock_table = MagicMock()
    mock_sb.table.return_value = mock_table
    mock_table.insert.return_value = mock_table
    mock_table.execute.return_value = MagicMock(data=[{"id": "row-1"}])

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        with patch("backend.routers.knowledge_base.supabase", mock_sb):
            response = await client.post(
                "/api/knowledge-base/articles/feedback",
                json={
                    "ticket_id": None,
                    "article_id": "kb-008",
                    "feedback": "deflected",
                    "query_text": "forgot password",
                },
            )

    assert response.status_code == 200
    body = response.json()
    assert body["success"] is True
    assert body["feedback_recorded"] is True
    assert body["deflected"] is True

    mock_sb.table.assert_called_once_with("kb_suggestion_interactions")
    inserted_payload = mock_table.insert.call_args[0][0]
    assert inserted_payload["ticket_id"] is None
    assert inserted_payload["is_pre_submission"] is True
    assert inserted_payload["interaction_type"] == "deflected"
    assert inserted_payload["company_id"] == "c-1"
    assert inserted_payload["user_id"] == "u-1"


@pytest.mark.asyncio
async def test_feedback_rejects_invalid_feedback_type():
    app = _build_test_app(mock_user={"id": "u-1", "company_id": "c-1", "role": "user"})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/knowledge-base/articles/feedback",
            json={
                "ticket_id": None,
                "article_id": "kb-008",
                "feedback": "invalid_type",
            },
        )
    assert response.status_code == 422


def test_supabase_articles_filters_to_null_company_when_unassigned():
    from backend.services.knowledge_base_service import KnowledgeBaseService

    mock_sb = MagicMock()
    mock_qb = MagicMock()
    mock_sb.table.return_value = mock_qb
    mock_qb.select.return_value = mock_qb
    mock_qb.eq.return_value = mock_qb
    mock_qb.is_.return_value = mock_qb
    mock_qb.or_.return_value = mock_qb
    mock_qb.order.return_value = mock_qb
    mock_qb.range.return_value = mock_qb
    mock_qb.execute.return_value = MagicMock(data=[])

    svc = KnowledgeBaseService(supabase_client=mock_sb)
    svc._query_supabase_articles("forgot password", limit=3, company_id=None)

    mock_qb.is_.assert_called_once_with("company_id", "null")


@pytest.mark.asyncio
async def test_category_articles_enforces_tenant_filter():
    app = _build_test_app(mock_user={"id": "u-1", "company_id": "c-1", "role": "user"})

    mock_sb = MagicMock()
    mock_qb = MagicMock()
    mock_sb.table.return_value = mock_qb
    mock_qb.select.return_value = mock_qb
    mock_qb.eq.return_value = mock_qb
    mock_qb.or_.return_value = mock_qb
    mock_qb.order.return_value = mock_qb
    mock_qb.limit.return_value = mock_qb
    mock_qb.execute.return_value = MagicMock(data=[])

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        with patch("backend.routers.knowledge_base.supabase", mock_sb):
            response = await client.get("/api/knowledge-base/categories/Account")

    assert response.status_code == 200
    mock_qb.or_.assert_called_once_with("company_id.eq.c-1,company_id.is.null")


@pytest.mark.asyncio
async def test_feedback_rejects_cross_tenant_or_unpublished_article_uuid():
    app = _build_test_app(mock_user={"id": "u-1", "company_id": "c-1", "role": "user"})
    other_article_id = "22222222-2222-2222-2222-222222222222"

    mock_sb = MagicMock()
    mock_qb = MagicMock()
    mock_sb.table.return_value = mock_qb
    mock_qb.select.return_value = mock_qb
    mock_qb.eq.return_value = mock_qb
    mock_qb.limit.return_value = mock_qb
    mock_qb.execute.return_value = MagicMock(
        data=[{"id": other_article_id, "company_id": "c-other", "status": "published"}]
    )

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        with patch("backend.routers.knowledge_base.supabase", mock_sb):
            response = await client.post(
                "/api/knowledge-base/articles/feedback",
                json={
                    "ticket_id": None,
                    "article_id": other_article_id,
                    "feedback": "viewed",
                },
            )

    assert response.status_code == 200
    assert response.json()["feedback_recorded"] is False
    mock_qb.insert.assert_not_called()
    mock_sb.rpc.assert_not_called()


@pytest.mark.asyncio
async def test_feedback_rejects_unknown_non_uuid_article_id():
    app = _build_test_app(mock_user={"id": "u-1", "company_id": "c-1", "role": "user"})
    mock_sb = MagicMock()
    mock_table = MagicMock()
    mock_sb.table.return_value = mock_table

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        with patch("backend.routers.knowledge_base.supabase", mock_sb):
            response = await client.post(
                "/api/knowledge-base/articles/feedback",
                json={
                    "ticket_id": None,
                    "article_id": "unknown-nonexistent-id",
                    "feedback": "deflected",
                },
            )

    assert response.status_code == 200
    assert response.json()["feedback_recorded"] is False
    mock_table.insert.assert_not_called()


def test_kb_matcher_accepts_eight_char_queries_and_suppresses_shorter():
    from backend.services.kb_matcher import kb_matcher_service

    assert kb_matcher_service.get_suggestions("pass", top_k=3) == []
    matches = kb_matcher_service.get_suggestions("password", top_k=3)
    assert len(matches) >= 1
