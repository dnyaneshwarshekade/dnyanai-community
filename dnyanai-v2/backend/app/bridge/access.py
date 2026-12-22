"""Use the same access checks before queuing, running and dispatching a schedule."""

from app.channels.whatsapp import norm_id, route_for


def matches(sender, values):
    return bool(norm_id(sender)) and norm_id(sender) in {norm_id(x) for x in values or []}


def access(cfg, chat, sender, name=""):
    if chat in (cfg.get("blockedChats") or []):
        return None
    route = (route_for(cfg, chat, name) or {}) if chat.endswith("@g.us") else {}
    if sender == "me":
        return "admin", route
    if not matches(sender, cfg.get("allowedSenders")) and not (
        route.get("allowRouteSenders")
        and (matches(sender, route.get("senders")) or matches(sender, route.get("triggerSenders")))
    ):
        return None
    role = (cfg.get("roles") or {}).get(norm_id(sender)) or route.get("role") or cfg.get("defaultRole") or "dev"
    return (role, route) if role in ("ask", "dev", "admin") else None
