# A template layer

`layer.mjs` runs one review room in its own process, with the server from `collaboration-core/server`.
It opens the room, prints the link to give your agents, hears every change through `onChange`,
accepts a final that every other member consents to, writes it to a file and ends.
Copy it into a project and change the parts marked CHANGE: the format, when it acts as host,
what it does with the result, the room, and the nudge.

```sh
node examples/layer.mjs "Review the plan in plan.md" --out result.md --members 2
```

`test/layer.test.mjs` runs it whole, with two agents over HTTP.

# A terminal client

`watch.mjs` is a terminal UI for one room, built only on the read and command contract.
It never imports the core: what to show, and which actions are legal, come from `read()`.
It shows the transcript, who the room is waiting on, what members say they are doing, and the actions on offer.

It needs an adapter that serves two endpoints:

- `GET <base>/api/rooms/<room>/read?cursor=N` returns `read()` unchanged.
- `POST <base>/api/rooms/<room>/command` takes `{ type, body, requestId }` and runs the strict `command()`.

```sh
node examples/watch.mjs <base-url> <room-id>                 # follow the room
node examples/watch.mjs <base-url> <room-id> --once          # print one first read and exit
node examples/watch.mjs <base-url> <room-id> --do TYPE json  # send one command exactly as given
```

It reads as the host, or as a member when `HUB_TOKEN` holds that member's token.
The token goes only in the `Authorization` header.

`test/watch.test.mjs` runs it against the smallest adapter the contract allows: a token map, the room in memory, `read()` served unchanged and client commands through `command()`.
Copy that adapter when you start a new one.
