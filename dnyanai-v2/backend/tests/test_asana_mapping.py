import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.services.asana import due_of, shape
from app.services.asana_start import Preparation, StartPolicy, describe


def policy():
    return StartPolicy(owner="1", workspace="2", project="3", projectName="Example",
                       fields={"4": "Stage", "5": "Milestone", "6": "Region"},
                       statusField="4", active="7", activeName="Started",
                       dateFields=["5"], inheritFields=["6"]).model_dump()


def test_custom_fields():
    config = policy()
    task = dict(gid="12345", projects=[], modified_at="1", custom_fields=[])
    parent = dict(projects=[dict(gid="3", archived=False)],
                  custom_fields=[dict(gid="6", enum_value={"gid": "8"})])
    schema = {gid: dict(name=name, resource_subtype="date" if gid == "5" else "enum")
              for gid, name in config["fields"].items()}
    schema["4"]["enum_options"] = [dict(enabled=True, gid="7", name="Started")]
    schema["6"]["enum_options"] = [dict(enabled=True, gid="8", name="North")]
    preview = describe(task, parent, config, schema)
    assert preview["attach"] and preview["project"] == "Example"
    assert [f["value"] for f in preview["fields"]] == ["7", "", "8"]
    assert [f["isStatus"] for f in preview["fields"]] == [True, False, False]
    assert preview["fields"][1]["date"]
    for change in ({"activeName": "Unknown"}, {"dateFields": []}, {"fields": {}}):
        with pytest.raises(HTTPException):
            describe(task, parent, config | change, schema)


def test_mapping_is_explicit():
    for change in ({"inheritFields": ["4"]}, {"dateFields": ["99"]}, {"project": "../other"}):
        with pytest.raises(ValidationError):
            StartPolicy.model_validate(policy() | change)


def test_read_only_mapping():
    task = dict(gid="1", custom_fields=[dict(gid="2", name="By", date_value={"date": "2030-01-02"}),
                                         dict(gid="3", name="Area", display_value="West")])
    assert due_of(task) == (None, None)
    row = shape(task, "2030-01-01", "2", "3")
    assert row["contextLabel"] == "West" and row["dueFrom"] == "custom" and row["due"] == "2030-01-02"
    assert due_of(task | {"due_on": "2030-01-04"}, "2") == ("2030-01-04", "due")


async def test_invalid_policy_stops_before_credentials(tmp_path):
    prep = Preparation(tmp_path)
    for data in (None, b"{}", b"invalid"):
        if data:
            prep.path.write_bytes(data)
        with pytest.raises(HTTPException) as err:
            await prep.prepare("12345")
        assert err.value.status_code == 409


async def test_changed_project_stops_before_task_access(tmp_path, monkeypatch):
    import json
    from contextlib import nullcontext
    from unittest.mock import AsyncMock

    prep = Preparation(tmp_path)
    prep.path.write_text(json.dumps(policy()))
    monkeypatch.setattr(prep.service, "_credentials", lambda: {})
    monkeypatch.setattr(prep.service, "_client", lambda _: nullcontext())
    monkeypatch.setattr(prep.service, "_identity", AsyncMock(return_value=({"gid": "1"}, {"gid": "2"})))
    call = AsyncMock(return_value={"data": {"gid": "3", "workspace": {"gid": "2"},
                                            "name": "Other", "archived": False}})
    monkeypatch.setattr(prep.service, "_call", call)
    with pytest.raises(HTTPException, match="Project changed"):
        await prep.prepare("12345")
    assert call.await_count == 1 and call.await_args.args[1:3] == ("GET", "projects/3")
