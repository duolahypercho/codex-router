- **The quota router hook carries the decision identity in the request metadata.**
  A chat-completions request now names its decision and session in the request
  metadata as well as in the headers, so a gateway that enforces the decision
  reads it from the request itself. See
  [the hook guide](docs/QUOTA-ROUTER-HOOK.md).
