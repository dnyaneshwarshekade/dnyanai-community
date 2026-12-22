"""Render model Markdown once, at plain-text display boundaries."""

from markdown_it import MarkdownIt

_parser = MarkdownIt("commonmark", {"html": False}).enable("table")


def _inline(tokens):
    parts = []
    for token in tokens:
        if token.type in ("softbreak", "hardbreak"):
            parts.append("\n")
        elif token.type == "link_open":
            start = len(parts)
            url = token.attrGet("href")
        elif token.type == "link_close":
            if url and url != "".join(parts[start:]):
                parts.append(f" ({url})")
        elif token.type == "image":
            parts.append(f"{token.content} ({token.attrGet('src')})")
        else:
            parts.append(token.content)
    return "".join(parts)


def readable(text: str) -> str:
    lines = []
    lists = []
    prefix = ""
    row = None
    for token in _parser.parse(text):
        kind = token.type
        if kind in ("ordered_list_open", "bullet_list_open"):
            lists.append((token.attrGet("start") or 1) if kind == "ordered_list_open" else None)
        elif kind in ("ordered_list_close", "bullet_list_close"):
            lists.pop()
        elif kind == "list_item_open":
            number = lists[-1]
            prefix = "  " * (len(lists) - 1) + ("• " if number is None else f"{number}. ")
            if number is not None:
                lists[-1] += 1
        elif kind == "list_item_close":
            prefix = ""
        elif kind == "tr_open":
            row = []
        elif kind == "tr_close":
            lines.append("  |  ".join(row))
            row = None
        elif kind in ("inline", "code_block", "fence"):
            value = _inline(token.children) if kind == "inline" else token.content.rstrip("\n")
            if row is not None:
                row.append(value)
                continue
            if lines and not lists:
                lines.append("")
            lines.append(prefix + value)
            prefix = ""
    return "\n".join(lines).strip() or text
