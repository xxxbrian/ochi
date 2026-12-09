/**
 * Entry of the end-to-end suite (`nsh test app/tests/`): the production app, unchanged, with the
 * realtime socket replaced (see `fakeSocket.ts`). `nsh test` requires an `App.tsx` beside the test
 * files; importing the real one runs its `mount`.
 */
import "./fakeSocket";
import "../App";
