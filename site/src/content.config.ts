import { defineCollection } from "astro:content";
import { docsSchema } from "@astrojs/starlight/schema";
import { glob } from "astro/loaders";

export const collections = {
	docs: defineCollection({
		loader: glob({
			pattern: "**/[^_]*.md",
			base: "../docs",
			generateId: ({ entry }) => {
				const slug = entry.replace(/\.md$/i, "");
				return slug === "index" ? "docs" : `docs/${slug}`;
			},
		}),
		schema: docsSchema(),
	}),
};
