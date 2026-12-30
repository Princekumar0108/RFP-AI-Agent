"""Optional IMAP portal email alerts collector (PDF Agent 2, Step 4 Method B).

Reads saved alert emails forwarded from portals such as SAM.gov, CanadaBuys,
India GeM/CPPP, UNGM, TED, and UK portals into RfpItem records.
"""

from __future__ import annotations

import email
import imaplib
import logging
import re
from datetime import datetime, timezone
from email.header import decode_header

import config
from collectors.tender_collector import RfpItem

logger = logging.getLogger(__name__)
URL_RE = re.compile(r"https?://[^\s<>\"')]+")


def _decode_subject(raw_subject: str | None) -> str:
    if not raw_subject:
        return ""
    parts = decode_header(raw_subject)
    decoded = []
    for chunk, charset in parts:
        if isinstance(chunk, bytes):
            decoded.append(chunk.decode(charset or "utf-8", errors="ignore"))
        else:
            decoded.append(str(chunk))
    return "".join(decoded).strip()


def _extract_text(msg: email.message.Message) -> str:
    if msg.is_multipart():
        chunks: list[str] = []
        for part in msg.walk():
            ctype = part.get_content_type()
            if ctype in {"text/plain", "text/html"}:
                payload = part.get_payload(decode=True)
                if payload:
                    chunks.append(payload.decode(part.get_content_charset() or "utf-8", errors="ignore"))
        return "\n".join(chunks)
    payload = msg.get_payload(decode=True)
    if payload:
        return payload.decode(msg.get_content_charset() or "utf-8", errors="ignore")
    return ""


def collect_imap_alerts(max_messages: int = 25) -> list[RfpItem]:
    """Fetch procurement alert links from a dedicated IMAP mailbox."""
    host = getattr(config, "IMAP_HOST", "").strip()
    port = int(getattr(config, "IMAP_PORT", 993) or 993)
    user = getattr(config, "IMAP_USER", "").strip()
    password = getattr(config, "IMAP_PASSWORD", "").strip()
    folder = getattr(config, "IMAP_FOLDER", "INBOX").strip() or "INBOX"

    if not host or not user or not password:
        logger.info("[imap_alerts] Skipped (IMAP_HOST / IMAP_USER / IMAP_PASSWORD not configured).")
        return []

    today = datetime.now(timezone.utc).date().isoformat()
    items: list[RfpItem] = []
    seen: set[str] = set()
    client: imaplib.IMAP4_SSL | None = None

    try:
        client = imaplib.IMAP4_SSL(host, port)
        client.login(user, password)
        client.select(folder, readonly=True)
        status, data = client.search(None, "UNSEEN")
        if status != "OK" or not data or not data[0]:
            return []

        ids = data[0].split()[-max_messages:]
        for msg_id in ids:
            res_status, msg_data = client.fetch(msg_id, "(RFC822)")
            if res_status != "OK" or not msg_data or not msg_data[0]:
                continue
            raw_bytes = msg_data[0][1]
            if not isinstance(raw_bytes, (bytes, bytearray)):
                continue
            msg = email.message_from_bytes(raw_bytes)
            subject = _decode_subject(msg.get("Subject")) or "Procurement Email Alert"
            body = _extract_text(msg)
            links = URL_RE.findall(body)
            clean_body = re.sub(r"<[^>]+>", " ", body)
            clean_body = re.sub(r"\s+", " ", clean_body).strip()[:1600]
            for link in links[:5]:
                if any(skip in link.lower() for skip in ("unsubscribe", "privacy", "mailto:", "fonts.googleapis")):
                    continue
                if link in seen:
                    continue
                seen.add(link)
                items.append(
                    RfpItem(
                        source="imap_alerts",
                        title=subject[:200],
                        description=clean_body,
                        url=link,
                        country="Global",
                        published=today,
                        collected_at=today,
                    )
                )
    except Exception as exc:
        logger.warning("[imap_alerts] IMAP read failed: %s", exc)
    finally:
        if client is not None:
            try:
                client.logout()
            except Exception:
                pass

    logger.info("[imap_alerts] collected %d item(s)", len(items))
    return items
