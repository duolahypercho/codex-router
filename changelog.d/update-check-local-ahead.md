- **Update checks no longer offer an already-applied remote revision.** A
  locally-ahead checkout is reported as current instead of as an available
  update merely because its commit SHA differs from `origin/main`.
