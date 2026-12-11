# Quota router hook

A quota controller can own route selection for a generic provider. The router
then asks that controller for exactly one decision per outbound inference
request and carries the decision identity on the request it forwards.

The controller stays the only owner of routes, quota and leases. The router
never selects a route, never keeps a decision of its own and never dispatches a
managed request that has no decision.

## Configuration

The hook is off until an operator writes a configuration file. The file lives
in the router state directory:

    <state dir>/quota-router-hook.json

The state directory is `~/.codex/codex-router` unless
`MODEL_ROUTER_STATE_DIR` says otherwise.

```json
{
  "version": 1,
  "controllerUrl": "http://127.0.0.1:8080",
  "alias": "commandcode",
  "managedProviders": ["managed-gateway"],
  "unmanagedProviders": ["local-vllm"],
  "tokenEnv": "QUOTA_ROUTER_TOKEN",
  "timeoutMs": 5000
}
```

| Field | Required | Meaning |
|---|---|---|
| `version` | yes | Configuration version. Only `1` is supported. An unknown version is refused, never guessed. |
| `controllerUrl` | yes | Base URL of the controller that owns the route decision. |
| `alias` | yes | The routing alias every managed request asks the controller for. |
| `managedProviders` | yes | Generic provider ids whose dispatch is managed. Every one of them needs a decision. |
| `unmanagedProviders` | no | Generic provider ids that keep the ordinary router path. |
| `tokenEnv` | no | Environment variable that holds the controller token. Defaults to `QUOTA_ROUTER_TOKEN`. |
| `timeoutMs` | no | Bound on one controller request. Defaults to `5000`, at most `60000`. |

The token stays in the environment, never in the configuration file. The
configuration file itself holds no credential.

A provider that is in neither list is refused before the dispatch. That is
deliberate: a typo in `managedProviders` must not silently open an
unmanaged path for a provider the controller owns.

## What the router sends

For every managed dispatch the router sends one route request to the
controller:

```http
POST /v1/routing/select
Authorization: Bearer <token>
Content-Type: application/json

{
  "version": 1,
  "session_id": "<conversation id of the request>",
  "capabilities": { "streaming": true, "tool_calling": false, "structured_output": false },
  "override": { "model_alias": "commandcode" }
}
```

The request carries request facts only. No prompt, transcript, tool argument,
reasoning or provider output reaches the controller.

The session id is the conversation id of the request itself. The router takes
it from the request headers and never from a configured fallback, because a
static session id would collapse every request into one controller session.

## What the router carries

The controller answers with a decision id. The router confirms that decision
against the controller and then forwards the request with the decision
identity on it:

| Header | Value |
|---|---|
| `x-quota-decision-id` | The decision id of this request. |
| `x-quota-conversation-id` | The session id the decision belongs to. |

The identity travels on the outbound request of every supported adapter hop,
including the Responses to Chat Completions translation.

A gateway that enforces the decision reads it from the request metadata, so
the router also carries it there. A chat-completions request gains:

```json
{
  "metadata": {
    "decision_id": "3cf05e5e2b636c5dfa4573f4",
    "session_id": "<conversation id>"
  }
}
```

The metadata names the same decision as the headers. A body that is not a JSON
object is forwarded unchanged: the router never rewrites a body it cannot
read, and a provider that speaks another protocol keeps the headers only.

## Failing closed

The router refuses the dispatch, before any upstream call, when the
controller does not answer, answers without a decision id, answers for another
session or another decision, answers without a deployment, or answers with a
decision that is older than its own freshness bound.

The router does not retry a managed request. A retry would either reuse a
decision that belongs to another attempt or dispatch without one, so the
managed path makes exactly one attempt and reports the failure.

## Opt-in

The hook only touches the providers the configuration names. Every other
provider keeps the ordinary router path, and a router without a configuration
file behaves exactly as before.
