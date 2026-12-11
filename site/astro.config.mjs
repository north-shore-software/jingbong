import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";

export default defineConfig({
	site: "https://jingbong.dev",
	integrations: [
		starlight({
			title: "jingbong",
			description:
				"An imaginary friend for Linear and GitHub, built for async, multi-threaded development – solo or with friends.",
			favicon: "/favicon.svg",
			logo: {
				light: "./src/assets/logo-on-light.png",
				dark: "./src/assets/logo-on-dark.png",
				replacesTitle: true,
			},
			social: [
				{
					icon: "github",
					label: "GitHub",
					href: "https://github.com/north-shore-software/jingbong",
				},
			],
			editLink: {
				baseUrl:
					"https://github.com/north-shore-software/jingbong/edit/main/site/",
			},
			head: [
				{
					tag: "link",
					attrs: {
						rel: "preconnect",
						href: "https://fonts.googleapis.com",
					},
				},
				{
					tag: "link",
					attrs: {
						rel: "preconnect",
						href: "https://fonts.gstatic.com",
						crossorigin: "",
					},
				},
				{
					tag: "link",
					attrs: {
						rel: "stylesheet",
						href: "https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;700&display=swap",
					},
				},
			],
			customCss: ["./src/styles/custom.css"],
			sidebar: [
				{ label: "Overview", slug: "docs" },
				{
					label: "Using Jingbong",
					items: [
						{ label: "How to interact", slug: "docs/interacting" },
						{ label: "Skills & commands", slug: "docs/skills" },
						{ label: "Sessions & checkouts", slug: "docs/sessions" },
						{ label: "GitHub PRs", slug: "docs/github" },
					],
				},
				{ label: "Worked flows", slug: "docs/flows" },
				{ label: "Setup", slug: "docs/setup" },
			],
		}),
	],
});
