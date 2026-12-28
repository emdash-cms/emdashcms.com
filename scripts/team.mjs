// Run node scripts/team.mjs to refresh the roster without a GitHub dependency at request time.
import { writeFile } from "node:fs/promises";

const repo = "emdash-cms/emdash";
async function get(url) {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: ${response.status}`);
	return response;
}

const governance = await (await get(`https://raw.githubusercontent.com/${repo}/main/GOVERNANCE.md`)).text();
function members(heading) {
	const section = governance.split(`### ${heading}\n`)[1]?.split("\n##")[0] ?? "";
	const people = [...section.matchAll(/^- \[([^\]]+)\]\(https:\/\/github\.com\/([\w-]+)\)/gm)];
	if (!people.length) throw new Error(`Missing governance list: ${heading}`);
	return people.map(([, label, login]) => ({
		login,
		name: label.startsWith("@") ? login : label.split(" (@")[0],
	}));
}

const [{ login: lead }] = members("Project Lead");
const maintainers = members("Maintainers");
if (!maintainers.some(({ login }) => login === lead))
	throw new Error("Project lead missing from maintainers");
for (const person of maintainers) {
	if (person.name === person.login) {
		const profile = await (await get(`https://api.github.com/users/${person.login}`)).json();
		person.name = profile.name?.trim() || person.login;
	}
}

const compare = new Intl.Collator("en", { sensitivity: "base" }).compare;
const surname = (name) => name.split(" ").at(-1);
maintainers.sort(
	(a, b) =>
		Number(b.login === lead) - Number(a.login === lead) ||
		compare(surname(a.name), surname(b.name)) ||
		compare(a.login, b.login),
);
const team = members("Other Project Team members")
	.map(({ login }) => login)
	.sort(compare);

const excluded = new Set(
	[...maintainers.map(({ login }) => login), ...team].map((login) => login.toLowerCase()),
);
const contributors = new Set();
for (let page = 1; ; page++) {
	const response = await get(`https://api.github.com/repos/${repo}/contributors?per_page=100&page=${page}`);
	for (const { login, type } of await response.json()) {
		if (type === "User" && !excluded.has(login.toLowerCase())) contributors.add(login);
	}
	if (!response.headers.get("link")?.includes('rel="next"')) break;
}
if (!contributors.size) throw new Error("Empty contributor list");
const data = { maintainers, team, contributors: [...contributors].sort(compare) };
await writeFile(new URL("../src/lib/team.json", import.meta.url), JSON.stringify(data, null, "\t") + "\n");
