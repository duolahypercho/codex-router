- **`refresh-catalog --help` prints usage instead of refreshing the catalog.** The
  command ignored its arguments, so asking for help rewrote the live merged
  catalog. `--help` and `-h` now only print usage, and any other argument is
  refused before anything is written.
