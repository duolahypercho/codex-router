- **A quota controller can own the route decision of a generic provider.** The
  new documented hook asks a controller for exactly one decision per managed
  dispatch and carries the decision identity on the outbound request, refuses a
  managed provider that is neither managed nor explicitly unmanaged, and never
  dispatches without a decision. See [the hook guide](docs/QUOTA-ROUTER-HOOK.md).
