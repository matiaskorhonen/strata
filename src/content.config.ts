// The Rubies in rubies/versions.toml, for their pages. Validated by
// scripts/rubies.ts as they're loaded, so the schema is only for the type.
import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { type RubyPage, rubiesLoader } from "../scripts/rubies-loader.ts";

const rubies = defineCollection({ loader: rubiesLoader(), schema: z.custom<RubyPage>() });

export const collections = { rubies };
