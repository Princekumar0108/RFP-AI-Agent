"""AI Proposal Draft generator matching Agent 2 Working Routine Step 4.

Drafts an initial bid brief (Requirements Matrix, Technical Approach, Team,
Timeline, Pricing Framework, and Compliance Checklist) from verified RFP data.
Never invents certifications, prior local contracts, or unstated budgets.
"""

from __future__ import annotations

import logging
from typing import Any, Callable, Optional

import config

logger = logging.getLogger(__name__)

PROPOSAL_SYSTEM_PROMPT = """You are a senior proposal architect preparing an initial bid brief for a Salesforce, HubSpot, CRM, web design, web application, and digital transformation consulting team.

Use ONLY facts present in the provided RFP record. Mark every item that must be checked against the official tender portal with "[Verify]". Never claim certifications or prior local contracts not provided.

Structure the output in Markdown with these exact headings:
## 1. Executive Summary
## 2. Requirements Matrix
(Markdown table: Requirement | Our Proposed Coverage | Status / Notes)
## 3. Technical Approach & Delivery Plan
## 4. Suggested Team & Roles
## 5. Indicative Timeline & Milestones
## 6. Pricing Framework & Assumptions
## 7. Compliance & Pre-Bid Verification Checklist"""


def _build_prompt(rfp_row: dict[str, Any]) -> str:
    return "\n".join(
        [
            f"Title: {rfp_row.get('Title', '')}",
            f"Source: {rfp_row.get('Source', '')}",
            f"Buyer: {rfp_row.get('Buyer', '') or 'Not listed'}",
            f"Country: {rfp_row.get('Country', '') or 'Not specified'}",
            f"Service Category: {rfp_row.get('Service Category', '')}",
            f"Deadline: {rfp_row.get('Deadline', '') or 'Unknown'} (Verified: {rfp_row.get('Deadline Verified', 'No')})",
            f"Estimated Value (source): {rfp_row.get('Estimated Value', '') or 'Not stated'}",
            f"Eligibility Risks: {rfp_row.get('Eligibility Risks', '')}",
            f"Remote Suitability: {rfp_row.get('Remote Suitability', '')}",
            f"Opportunity URL: {rfp_row.get('Opportunity URL', '')}",
            f"Summary: {rfp_row.get('Summary', '')}",
            f"Why It Matches: {rfp_row.get('Why It Matches', '')}",
        ]
    )


def _call_claude_proposal(prompt: str) -> str:
    import anthropic

    client = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY)
    response = client.messages.create(
        model=config.CLAUDE_MODEL,
        max_tokens=2000,
        system=PROPOSAL_SYSTEM_PROMPT,
        messages=[{"role": "user", "content": prompt}],
    )
    return response.content[0].text.strip()


def draft_proposal(
    rfp_row: dict[str, Any],
    *,
    llm_caller: Optional[Callable[[str], str]] = None,
) -> str:
    """Return a Markdown proposal brief for a qualified RFP record."""
    if llm_caller is None and not config.ANTHROPIC_API_KEY:
        raise RuntimeError("ANTHROPIC_API_KEY is not set in .env.")

    prompt = _build_prompt(rfp_row)
    caller = llm_caller or _call_claude_proposal
    draft = caller(prompt).strip()
    if not draft:
        raise RuntimeError("Empty proposal draft returned.")
    logger.info("[proposal] Draft generated for '%s'.", rfp_row.get("Title", ""))
    return draft
