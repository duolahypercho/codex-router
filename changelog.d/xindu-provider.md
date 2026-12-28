- **Xindu is available as a catalog-only provider.** Set a Xindu API key and
  run `./bin/curate-models xindu` to choose from your account's models.
  Only models with a known Responses or Chat Completions route can be added.
  Before upgrading, check `./bin/model-router codex providers generic list`.
  Custom IDs `xindu` and `xindu-responses` now conflict with built-in IDs
  and can prevent all custom endpoints from loading. Use the old CLI to
  recreate each match under a new ID and verify it before removing the old
  endpoint. See [the upgrade steps](docs/PROVIDERS.md#catalog-only-providers).
