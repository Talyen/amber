"""Classify the security named in each public Form 25, keeping ambiguous notices."""

from hashlib import sha256
from html import unescape
import re
from xml.etree import ElementTree


def classify(raw, expected_issuer):
    """Only clear notices that explicitly describe a non-common security."""
    text = raw.decode("utf-8", errors="replace")
    documents = re.findall(r"<XML>(.*?)</XML>", text, flags=re.IGNORECASE | re.DOTALL)
    titles = []
    for document in documents:
        try:
            form = ElementTree.fromstring(document.strip())
        except ElementTree.ParseError:
            continue
        if form.tag.rsplit("}", 1)[-1] != "notificationOfRemoval":
            continue
        issuer = form.findtext(".//{*}issuer/{*}cik")
        if not issuer or issuer.zfill(10) != expected_issuer:
            return {"issuerId": expected_issuer, "sha256": sha256(raw).hexdigest(), "class": "unresolved-issuer", "titles": []}
        titles.extend(unescape((title.text or "").strip()) for title in form.findall(".//{*}descriptionClassSecurity"))
    if not titles or any(not title for title in titles):
        kind = "unresolved-class"
    elif all(re.search(r"\b(?:preferred|preference)\b", title, re.IGNORECASE) and
             not re.search(r"\b(?:common|ordinary)\s+(?:stock|shares)\b", title, re.IGNORECASE) for title in titles):
        kind = "preferred-equity"
    elif all(re.search(r"\b(?:notes|debentures|bonds)\b", title, re.IGNORECASE) and
             not re.search(r"\b(?:common|ordinary)\s+(?:stock|shares)\b", title, re.IGNORECASE) for title in titles):
        kind = "debt"
    elif any(re.search(r"\b(?:common|ordinary)\s+(?:stock|shares)\b", title, re.IGNORECASE) for title in titles):
        kind = "common-equity"
    else:
        kind = "unresolved-class"
    return {"issuerId": expected_issuer, "sha256": sha256(raw).hexdigest(), "class": kind, "titles": titles}
