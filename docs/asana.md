# Optional Asana configuration

Leave these files absent to keep Asana disconnected. Store them outside Git, under the application profile. The launcher uses `$DNYAN_DATA` or, by default, `~/.local/share/dnyanai-community` as its home. Use private directories and mode 0600 for both files. All IDs and labels below are fictional.

## Task display

Create `.asana/credentials` inside that profile. Supply one key per line with no shell quotes. Use an account with only the access you intend to grant.

```text
token=REPLACE_LOCALLY
default_workspace_gid=20
due_field_gid=50
context_field_gid=60
```

Only the token is required. Set the workspace explicitly if you belong to several. Without a workspace ID, the first available workspace is selected. The last two entries are optional custom field IDs. The task list prefers the native due date, then a mapped date if provided. The context field supplies an extra label. Day boundaries for Asana summaries use UTC.

Connecting credentials enables the integration, including task actions within the account’s permissions. The bridge dry-run setting does not disable all dashboard actions. Remove credentials and restart to disconnect.

## Optional task preparation

The bundled dry-run bridge disables task preparation. For a separately managed live bridge, put `asana-start.json` in its admin state directory, normally `.local/state/dnyanadmin` under the profile. Existing policies must explicitly specify all required mappings. There are no built-in project or workflow names.

```json
{
  "owner": "10",
  "workspace": "20",
  "project": "30",
  "projectName": "Example project",
  "fields": {"40": "Stage", "50": "Milestone", "60": "Region"},
  "statusField": "40",
  "active": "70",
  "activeName": "Started",
  "dateFields": ["50"],
  "inheritFields": ["60"]
}
```

Use string IDs and exact names. The fields map must match the entire project schema. The status field and active option are required. The two lists are optional and must not overlap each other or the status field. Only enum and date fields are supported. Only explicitly selected enum fields can take suggestions from a parent task in the approved project. Review the preview before confirming an attachment, which can change task visibility.

If the identity, project, option or field schema changes, review the local file and request a new preview. Do not share your mapping in a support request.
