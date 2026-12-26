# Security policy

## Supported versions

The latest release only. Please update before you report a problem, if you can.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: open the repository's **Security** tab → **Report a
vulnerability**. Do not open a public issue.

Please include:

- the version (`kanished version`, or the tag of the image) and how you run it: Docker or the program, and which reverse
  proxy;
- what an attacker can do, and what they need for it: nothing, a view link, an edit link, or access to the server;
- the steps to see it.

Use a test room. Leave out links, keys, tokens, personal codes and content of real boards.

We aim to answer within 7 days.

## Scope

In scope: the server, the web app, the bridge (`kanished mcp`) and the Docker image.

Out of scope, because they are known and documented:

- an operator who changes the server and sends changed page code, or keeps the keys of a board that is open to a web AI
  app;
- people with an edit link who write in the name of others;
- making a server slow by sending more than the documented limits allow, for example from many addresses.

What the server and its operator can and cannot see is in [docs/SECURITY.md](docs/SECURITY.md).
