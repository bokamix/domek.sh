# Contributing

Thanks for wanting to help with domek.sh.

- **Bugs:** use **Report a bug** in the app or `domek bug` – it prepares an issue with your version and system (secrets
  and paths masked, you review it before anything is sent).
- **Security problems:** not in a public issue – see [SECURITY.md](SECURITY.md).
- **Code:** how to run the app from a clone and the tests: [docs/development.md](docs/development.md). Tests never call
  a real `claude` and never touch your real `~/.domek` – please keep it that way in new tests. Run `npm test` before
  opening a pull request, and keep one change per pull request.
- **Docs:** user documentation lives in [docs/](docs/README.md); a change in behaviour should update the matching page.
