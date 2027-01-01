import { serve } from "../mcp.ts";
import { Retrieval } from "../retrieval.ts";
import { fake, fixture } from "./fixtures.ts";

await serve(new Retrieval(fake, fixture().net));
