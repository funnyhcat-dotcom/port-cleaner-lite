# Demo

Start a local server, then inspect it:

```bash
python3 -m http.server 3000
port-cleaner-lite 3000
```

Free the port only when you really want to stop that process:

```bash
port-cleaner-lite 3000 --kill --yes
```
