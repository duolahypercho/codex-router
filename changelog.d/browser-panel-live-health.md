- **The browser companion now shows live router activity.** Its `router_health`
  bridge previously returned a hard-coded healthy response without the activity
  payload, so the read-only panel displayed Idle while requests were generating.
  The bridge now returns the router's actual health report, including active
  requests, model and session details, and dependency status.
