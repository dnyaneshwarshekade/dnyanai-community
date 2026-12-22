"""Shared multilingual signals. Routing hints never grant a capability."""

import re
import unicodedata


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).casefold()
    return " ".join("".join(c for c in text if unicodedata.category(c) != "Cf").split())


# Python's word boundaries split Devanagari vowel marks. Match those forms as phrases.
DESTRUCTIVE = re.compile(
    r"\b(?:delete|remove|erase|wipe|purge|drop|destroy|truncate|hata(?:o|na|\s*do)?|mita(?:o|na|\s*do)?)\b"
    r"|हटव|हटा|काढून टाक|काढा|मिटा|डिलीट|डिलिट|पुसून टाक"
)
CHANGE = re.compile(
    r"\b(?:deploy|redeploy|restart|migrate|rollback|roll back|push|publish|merge|shutdown|stop|reboot|"
    r"apply|send|execute|badal(?:o|\s*do)?)\b|तैनात|डिप्लॉय|रीस्टार्ट|रिस्टार्ट|बंद कर|बदला|पाठवा"
)
QUESTION = re.compile(r"\b(?:kisne|kaun|kiske|kab|kahan|kya tha|kyun)\b|कोणी|कधी|कुठे|काय ठर|किसने|कब किया|कोणत्या")


def risk(text: str) -> str:
    clean = normalize(text)
    if DESTRUCTIVE.search(clean):
        return "destructive"
    if CHANGE.search(clean):
        return "change"
    return "read"
