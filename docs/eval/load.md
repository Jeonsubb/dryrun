# Twenty visitors at once

```
$ node --max-old-space-size=400 dist/server/index.js
$ npm run eval:load -- --visitors 20
20 visitors at once, 20 incidents resolved, 58 s
1502 clicks: half within 4 ms, 99 of 100 within 148 ms, the slowest 298 ms
```

Every visitor starts a recorded incident at the same moment, and somebody clicks in every store while it runs. This was one process on a MacBook that was busy with a 9B model at the same time. Its memory, read once a second, peaked at 280 MB. Every store was saved to disk before each finished step. Before that was added, the same test peaked at 206 MB and was just as fast.

No model is called here, because the answers are recorded. So this is the cost of the simulator, the rehearsals, the journal and the event streams. Clients and server shared the machine, and nothing crossed a network.
