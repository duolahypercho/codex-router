- **A managed-service restart no longer writes into the caller's stdout.**
  `restartRouterServiceIfInstalled` spawned the service restart with
  inherited stdio, so the service child's `{"state":"running"}` line landed
  ahead of CLI output such as `providers generic remove --json` and
  corrupted it whenever a service was installed. The restart output is now
  captured and discarded on success, and surfaced in the thrown error on
  failure, leaving stdout to the caller.
