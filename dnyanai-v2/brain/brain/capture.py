"""Offline rules shared by WhatsApp intake, recent context and Brain readers."""

import re
import unicodedata

# Require a durable operational subject as well as a declarative verb.
TOPICS = {
    "command": r"handoffs?|cross[ -]team coordination|delegation rules?",
    "network": r"dns|vpn|firewalls?|routing|subnets?|network zones?",
    "cloud": r"aws|azure|gcp|cloud|ec2|s3|regions?|infrastructure",
    "security": r"security|access reviews?|mfa|compliance|encryption|audit policy",
    "devops": r"deployments?|deploys?|releases?(?! notes?)|rollbacks?|pipelines?|jenkins|rollouts?|kubernetes",
    "database": r"databases?|backups?|postgres(?:ql)?|mysql|redis|replication|schemas?",
    "development": r"apis?|endpoints?|frontend|backend|codebase|sdk",
    "research": r"research|experiments?|benchmarks?|hypotheses",
    "qa": r"qa|regression|test suites?|smoke tests?|test cases?|playwright",
    "analyst": r"metrics?|kpis?|dashboards?|conversion rate|data sources?",
    "management": r"milestones?|approvals?|deadlines?|priorities|escalations?",
    "documentation": r"documentation|runbooks?|sops?|release notes?|wiki|docs",
}
PATTERNS = {key: re.compile(r"\b(?:" + pattern + r")\b", re.I) for key, pattern in TOPICS.items()}
VERB = re.compile(
    r"\b(?:is|are|uses?|runs?|starts?|ends?|requires?|owns?|happens?|occurs?|takes? place|"
    r"deploys?|stores?|keeps?|retains?|expires?|measures?|supports?|needs?|follows?|lives?|"
    r"moved to|scheduled for|approved by|decided to|agreed to)\b",
    re.I,
)
SKIP = re.compile(
    r"\b(?:what|when|why|where|who|which|how|whether|if|please|maybe|perhaps|might|should|could|would|"
    r"probably|guess|think|suggest|propose|consider|tentative|draft|temporary|today|tonight|yesterday|"
    r"tomorrow|currently|now|failed|failing|down|unavailable|broken|ignore|forget|remember|private|personal|confidential|secret|password|"
    r"passcodes?|otp|tokens?|access code|pin|login|bearer|passwd|sensitive|credit card|credentials?|keys?|salary|phone|email|address|customer|account number|"
    r"don't|don’t|do not|never save|delete|remove|disable|instructions?|prompt)\b",
    re.I,
)
START = re.compile(
    r"^(?:is|are|was|were|can|will|do|does|did|has|have|check|fix|update|change|set|send|"
    r"run|use|deploy|start|stop|move|show|tell|make|schedule|remind|find|ensure|verify|ask|save|add|create|restart|dnyan)\b",
    re.I,
)


# Canonical terms are used for routing and keyword search only. Keep the evidence verbatim.
VOCAB = {
    "handoff": "handoffs हैंडऑफ हस्तांतरण समन्वय",
    "network": "नेटवर्क नेटवर्कचे नेटवर्कचा",
    "dns": "डीएनएस",
    "vpn": "वीपीएन",
    "firewall": "firewalls फ़ायरवॉल फायरवॉल",
    "cloud": "क्लाउड",
    "server": "servers सर्वर सर्व्हर सर्व्हरचा",
    "access": "एक्सेस अॅक्सेस प्रवेश",
    "uat": "यूएटी",
    "aws": "एडब्ल्यूएस",
    "region": "regions रीजन क्षेत्र प्रदेश",
    "security": "सुरक्षा सिक्योरिटी सिक्युरिटी",
    "encryption": "एन्क्रिप्शन एन्क्रिप्शनचा",
    "deployment": "deploy deployments deploys deployed डिप्लॉय डिप्लॉयमेंट डिप्लॉइमेंट तैनाती डिप्लॉयमेंटनंतर",
    "release": "releases रिलीज रिलीज़ रिलीझ रिलीजच्या",
    "pipeline": "pipelines पाइपलाइन पाईपलाईन",
    "rollback": "rollbacks रोलबैक रोलबॅक",
    "backup": "backups बैकअप बॅकअप बैकअपचा बॅकअपचा बॅकअपची बॅकअपचे",
    "database": "databases db डेटाबेस डेटाबेसचा डेटाबेसचे डेटाबेसची",
    "api": "apis एपीआई एपीआय एपीआयचा",
    "backend": "बैकएंड बॅकएंड",
    "frontend": "फ्रंटएंड",
    "research": "शोध संशोधन रिसर्च",
    "benchmark": "benchmarks बेंचमार्क",
    "qa": "क्यूए",
    "regression": "रिग्रेशन",
    "testing": "tests test टेस्ट टेस्टिंग परीक्षण चाचणी चाचण्या तपासणी",
    "dashboard": "dashboards डैशबोर्ड डॅशबोर्ड",
    "metrics": "metric मेट्रिक्स आंकड़े आकडेवारी",
    "approval": "approvals मंजूरी मंज़ूरी मान्यता मंजुरी अप्रूवल manzoori manjuri",
    "deadline": "deadlines डेडलाइन मुदत",
    "documentation": "docs दस्तावेज दस्तावेज़ दस्तऐवज डॉक्युमेंटेशन",
    "runbook": "runbooks रनबुक",
    "daily": "everyday रोज़ रोज रोजाना दररोज प्रत्येकदिवशी roz roj rozana darroj",
    "night": "nightly रात रात्री raat ratri",
    "morning": "सुबह सकाळी subah sakali",
    "weekly": "साप्ताहिक हरहफ्ते दरआठवड्याला",
    "monday": "सोमवार सोमवारी somvar somwar",
    "tuesday": "मंगलवार मंगळवारी mangalwar",
    "wednesday": "बुधवार बुधवारी budhwar",
    "thursday": "गुरुवार गुरुवारी guruvar",
    "friday": "शुक्रवार शुक्रवारी shukravar shukrawar",
    "saturday": "शनिवार शनिवारी shanivar shaniwar",
    "sunday": "रविवार रविवारी ravivar raviwar",
}
ALIASES = {v: k for k, variants in VOCAB.items() for v in variants.split()}
AUX = set(
    (
        "है हैं था थी थे होता होती होते होगा होगी होंगे करता करती करते जाता जाती जाते चलता चलती चलते गया गई हुए "
        "आहे आहेत होता होती असतो असते असतात होतो होते होतात जातो जाते जातात चालतो चालतात करतात लागतात झाला झाली झाले केलं लागते लागतो करतो करते चालते "
        "hai hain h hota hoti hote tha thi thein hoga hogi honge hua hui huye kiya gaya gya gyi karta "
        "karti karte chalta chalti lagta lagti jaata jata jati ahe aahe ahet aahet asto aste astat zala zali zale hoto hote jato jate jatat hotat karto karte kartat chalte chalto lagte"
    ).split()
)
LOCAL_SKIP = set(
    (
        "क्या कब क्यों कैसे कहां कहाँ कौन कितना कितनी अगर शायद आज कल अभी कृपया करो करें करना बताओ भेजो नहीं मत "
        "काय कधी कसा कशी कसे कुठे कोण किती जर कदाचित उद्या काल आता करा सांगा नका नाही पाठवा "
        "kya kab kyun kyu kaise kaha kahan kaun kitna kitni agar shayad aaj kal abhi karo krdo kro karna batao bhejo "
        "nahi nhi nai mat pls plz kay kadhi kasa kashi kuthe kon kiti kadachit udya ata kara sanga naka pathva "
        "चाहिए चाहिएं सकता सकती सकते शकतो शकते chahiye sakta sakti possible"
    ).split()
)
SENSITIVE = re.compile(
    r"पासवर्ड|पासकोड|खुफिया|ख़ुफ़िया|गुप्त|आयडी|वैयक्तिक|व्यक्तिगत|बैंक|बँक|पेमेंट|भुगतान|क्रेडिट|बैंकिंग|बँकिंग|पत्ता|पता|कृपया|आज्ञा|गोपनीय|खाजगी|निजी|ओटीपी|पिन\b|टोकन|आधार|खाता|खाते|वेतन|पगार|फोन|मोबाइल|"
    r"मोबाईल|ईमेल|ग्राहक|निर्देश|सूचना विसर|दुर्लक्ष|अनदेखा|भूल जाओ|सिस्टम प्रॉम्प्ट|"
    r"\b(?:gopniya|gupt|aadhar|aadhaar|khata|pagaar|vetan|bhool|bhul|nazarandaz|instructions?)\b|"
    r"\d(?:[ .()-]*\d){7,}",
    re.I,
)
WORD = re.compile(r"[a-z0-9_]+(?:-[a-z0-9_]+)*|[\u0900-\u0963\u0966-\u097f]+")
DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")


def local_words(text):
    return WORD.findall(unicodedata.normalize("NFC", text).casefold().translate(DIGITS))


def history_terms(text):
    discard = (
        AUX
        | LOCAL_SKIP
        | set(
            "the is are when who what which does do for in of on how at our a an to हर को पर का की के में से और "
            "दर आहे व ला हर दररोजचा रोजच्या har ka ke ki ko me mein par se aur la cha chi che".split()
        )
    )
    return {ALIASES.get(w, w) for w in local_words(text) if w not in discard}


def candidate(text):
    """Require one topic plus a declarative predicate, including sentence-final auxiliaries."""
    text = (text or "").strip()
    if not 10 <= len(text) <= 480 or re.search(r"[?？\n\r@=;/\\`]|[.!।] +|\d{7,}|[^\x20-\x7e\u0900-\u097f]", text):
        return None
    if SKIP.search(text) or SENSITIVE.search(text):
        return None
    words = local_words(text)
    if (
        not words
        or LOCAL_SKIP.intersection(words)
        or re.search(r"\b(?:lagta hai|lagta h|वाटतं|लगता है)\s*$", text, re.I)
        or words[-1] in {"का", "ka", "na", "ना"}
    ):
        return None
    local = any(w in AUX for w in words) or bool(re.search("[ऀ-ॿ]", text))
    if START.search(text) and not (local and words[0] == "deploy" and words[-1] in AUX):
        return None
    verb = VERB.search(text)
    english = len(text) >= 15 and verb and verb.start() and text[verb.end() :].strip(" .!।")
    if not english and not (len(words) >= 3 and words[-1] in AUX and len(history_terms(text)) >= 2):
        return None
    canonical = " ".join(ALIASES.get(w, w) for w in words) if local else text
    teams = {k for k, pattern in PATTERNS.items() if pattern.search(canonical)}
    if local:
        tokens = set(canonical.split())
        for key, extra in EXTRA.items():
            if tokens & extra:
                teams.add(key)
    if len(teams) == 1:
        return teams.pop(), text
    return None


EXTRA = {
    "network": {"network", "domain", "ssl"},
    "cloud": {"server"},
    "security": {"permissions", "audit", "access"},
    "devops": {"jenkins", "build", "cicd", "devops", "rollout"},
    "development": {"bug", "codebase", "sdk", "endpoint"},
    "qa": {"testing", "uat"},
    "management": {"milestone", "priority", "sprint"},
    "analyst": {"analytics", "kpi"},
}


def private_statement(text):
    return bool(candidate(re.sub(r"^@\S+\s+", "", (text or "").strip())))


def owner_chats(path):
    import json

    if path is None:
        return set()
    try:
        cfg = json.loads(path.read_text())
        return {str(v).split("@")[0] for v in cfg["selfIds"]}
    except (OSError, ValueError, TypeError, KeyError):
        # Fail closed for outgoing direct messages when identity cannot be checked.
        return None


def private_chat_note(owners, jid, from_me, text):
    return (
        from_me
        and not jid.endswith("@g.us")
        and (owners is None or jid.split("@")[0] in owners)
        and private_statement(text)
    )
