- **`test-model --effort` works on Responses providers.** The probe sent both
  `reasoning` and `reasoning_effort`, and the router's own Responses adapter
  refuses a request carrying both, so every effort on every Responses route
  failed with HTTP 400 without reaching the provider. Those routes now get only
  the nested field; other providers still get both.
