- **`doctor` reports withdrawn models on variant providers again.** A provider
  such as `opencode-go-responses` could keep an old cached model list of its own,
  and that stale list hid the fresh one its owner `opencode-go` had fetched, so a
  model the provider had withdrawn was never reported. A stale entry now defers
  to the owner's list for the same endpoint.
