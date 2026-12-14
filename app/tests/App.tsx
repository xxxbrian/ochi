/**
 * Entry of the end-to-end suite (`nsh test app/tests/`): the production app, unchanged, with the
 * server's event streams driven by the test (see `fakeEvents.ts`). `nsh test` requires an `App.tsx`
 * beside the test files; importing the real one runs its `mount`.
 */
import "./fakeEvents";
import "../App";
