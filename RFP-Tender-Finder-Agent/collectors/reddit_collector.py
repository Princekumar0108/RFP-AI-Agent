"""Official Reddit API collector using PRAW (PDF Agent 1, Step 4).

Searches public subreddits for Salesforce, HubSpot, CRM, and web development
buying signals. Never scrapes Reddit HTML.
"""

from __future__ import annotations

import logging
import time
from datetime import datetime, timedelta, timezone

import config

logger = logging.getLogger(__name__)

REDDIT_SUBREDDITS = ["salesforce", "hubspot", "forhire", "sales", "CRM", "smallbusiness"]
REDDIT_QUERIES = [
    "looking for salesforce consultant",
    "need salesforce developer",
    "recommend salesforce partner",
    "hubspot consultant",
    "hubspot implementation help",
    "salesforce implementation help",
    "sms inside salesforce",
    "ai dialer crm",
]


def collect_reddit(days_back: int = 14, limit_per_query: int = 25) -> list[dict]:
    """Collect recent buying-signal posts via the official Reddit API (PRAW)."""
    client_id = getattr(config, "REDDIT_CLIENT_ID", "").strip()
    client_secret = getattr(config, "REDDIT_CLIENT_SECRET", "").strip()
    user_agent = getattr(config, "REDDIT_USER_AGENT", "lead-agent/1.0").strip()

    if not client_id or not client_secret:
        logger.info("[reddit] Skipped (REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET not set).")
        return []

    try:
        import praw
    except ImportError:
        logger.warning("[reddit] Install 'praw' to enable Reddit collection.")
        return []

    reddit = praw.Reddit(
        client_id=client_id,
        client_secret=client_secret,
        user_agent=user_agent,
    )
    cutoff = datetime.now(timezone.utc) - timedelta(days=days_back)
    items: list[dict] = []
    seen_ids: set[str] = set()

    for sub_name in REDDIT_SUBREDDITS:
        subreddit = reddit.subreddit(sub_name)
        for query in REDDIT_QUERIES:
            try:
                for post in subreddit.search(query, sort="new", time_filter="month", limit=limit_per_query):
                    if post.id in seen_ids:
                        continue
                    seen_ids.add(post.id)
                    created = datetime.fromtimestamp(post.created_utc, tz=timezone.utc)
                    if created < cutoff:
                        continue
                    items.append(
                        {
                            "source": "reddit",
                            "title": post.title,
                            "text": (post.selftext or "")[:3000],
                            "url": f"https://www.reddit.com{post.permalink}",
                            "author": str(post.author) if post.author else "",
                            "posted_at": created.isoformat(),
                        }
                    )
            except Exception as exc:
                logger.warning("[reddit] %s / %s: %s", sub_name, query, exc)
            time.sleep(1)

    logger.info("[reddit] collected %d items", len(items))
    return items
