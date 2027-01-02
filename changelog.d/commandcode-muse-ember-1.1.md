- **Command Code's Muse Ember 1.1 is now a routed model.** Command Code's
  Provider API lists `meta/muse-ember-1.1`, but curation refused it because its
  protocol had not been verified. Live probes show it answers on Chat
  Completions and is refused on Messages, so the registry now carries
  `commandcode/muse-ember-1.1` with a 1M context window, 900K auto-compact,
  text-plus-image input and the single `high` effort of the other Command Code
  Muse routes. Command Code rejects a forced `tool_choice` for this model, so
  it uses the `auto-tool-choice` request profile.
