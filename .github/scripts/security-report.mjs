// Turns the JSON of a failed security check into the Markdown of its issue
// (.github/workflows/security.yml): what was found, where it comes in and the
// commands that fix it. No dependencies, so it runs on the runner's own Node.
//
//   cargo deny --format json check advisories 2> audit.json
//   node security-report.mjs cargo-deny audit.json
//
//   npm audit --json > audit.json
//   node security-report.mjs npm-audit audit.json package-lock.json
import { readFileSync } from "node:fs";

const [kind, reportFile, lockFile] = process.argv.slice(2);
const reports = { "cargo-deny": cargoDeny, "npm-audit": npmAudit };
if (!reports[kind] || !reportFile) {
	console.error("usage: security-report.mjs cargo-deny <json> | npm-audit <json> <package-lock.json>");
	process.exit(2);
}
console.log(reports[kind](readFileSync(reportFile, "utf8")));

// --- cargo deny -------------------------------------------------------------

/** cargo deny writes one JSON object per line: diagnostics, log lines and a summary. */
function cargoDeny(output) {
	const entries = output.split("\n").filter(Boolean).map(parseLine);
	const findings = entries
		.filter((entry) => entry.type === "diagnostic" && entry.fields.severity === "error" && entry.fields.graphs?.length)
		.map(({ fields }) => {
			const { name, version } = fields.graphs[0].Krate;
			const solution = fields.notes?.find((note) => note.startsWith("Solution: "))?.slice("Solution: ".length);
			return {
				name,
				version,
				yanked: fields.code === "yanked",
				code: fields.code,
				id: fields.advisory?.id,
				title: fields.advisory?.title ?? fields.message,
				// "Upgrade to >=1.0.157 (try `cargo update -p serde_json`)", or no safe upgrade.
				fixedIn: solution?.match(/^Upgrade to (.+?)(?: \(try .*)?$/)?.[1],
				...usage(fields.graphs[0])
			};
		});
	if (findings.length === 0) {
		return unfinished("cargo deny check advisories", entries.map((entry) => entry.fields?.message ?? entry.raw));
	}

	const advisories = findings.filter((finding) => !finding.yanked);
	const yanked = findings.filter((finding) => finding.yanked);
	const lines = [
		`\`cargo deny check advisories\` found ${list([count(advisories, "advisory", "advisories"), count(yanked, "yanked crate", "yanked crates")])} in \`Cargo.lock\`.`
	];
	if (advisories.length > 0) {
		lines.push("", "### Advisories", "", ...table(
			["Crate", "Advisory", "Type", "Fixed in", "Reaches", "Comes in through"],
			advisories.map((f) => [
				code(`${f.name} ${f.version}`),
				`[${f.id}](https://rustsec.org/advisories/${f.id}): ${text(f.title)}`,
				f.code,
				f.fixedIn ? code(f.fixedIn) : "no fix yet",
				f.reaches,
				f.path
			])
		));
	}
	if (yanked.length > 0) {
		lines.push(
			"",
			"### Yanked crates",
			"",
			"The author withdrew these versions from crates.io. That is not always for a security reason, the changelog of the crate says why.",
			"",
			...table(
				["Crate", "Reaches", "Comes in through"],
				yanked.map((f) => [code(`${f.name} ${f.version}`), f.reaches, f.path])
			)
		);
	}

	// One command: crates that pin each other (serde and serde_core) only move together.
	const fixable = unique(findings.filter((f) => f.yanked || f.fixedIn).map((f) => `-p ${f.name}@${f.version}`));
	lines.push("", "### What to do", "");
	if (fixable.length > 0) {
		lines.push(
			"Update the crates, check again and commit `Cargo.lock`:",
			"",
			"```sh",
			`cargo update ${fixable.join(" ")}`,
			"cargo deny check",
			"```",
			"",
			"When a crate stays on the old version, another crate pins it: `cargo tree --target all --invert <crate>` shows which one has to be updated first."
		);
	}
	const ids = unique(advisories.filter((f) => !f.fixedIn).map((f) => f.id));
	if (ids.length > 0) {
		lines.push(
			"",
			`There is no fixed version for ${list(ids)}. Replace the crate, or when the advisory does not apply here, add it to \`ignore\` under \`[advisories]\` in \`deny.toml\`:`,
			"",
			"```toml",
			...ids.map((id) => `{ id = "${id}", reason = "..." },`),
			"```"
		);
	}
	return lines.join("\n");
}

function parseLine(line) {
	try {
		return JSON.parse(line);
	} catch {
		return { raw: line };
	}
}

/**
 * Walks the inverted dependency graph from a crate up to the workspace crates.
 * `kind` on a parent says how the parent depends on the child; a crate that only
 * has dev or build dependencies on the way up is in no shipped binary.
 */
function usage(graph) {
	const key = ({ Krate }) => `${Krate.name}@${Krate.version}`;
	const isOurs = ({ Krate }) => Krate.name.startsWith("muxmultitool-");
	// A crate is written out once, later mentions only say `repeat`.
	const parents = new Map();
	const collect = (node) => {
		if (node.parents) parents.set(key(node), node.parents);
		node.parents?.forEach(collect);
	};
	collect(graph);

	const walk = (follow) => {
		const reached = new Set();
		const seen = new Set([key(graph)]);
		let path;
		for (const queue = [[graph]]; queue.length > 0;) {
			const trail = queue.shift();
			for (const parent of parents.get(key(trail[0])) ?? []) {
				if (seen.has(key(parent)) || !follow(parent)) continue;
				seen.add(key(parent));
				const next = [parent, ...trail];
				if (isOurs(parent)) {
					reached.add(parent.Krate.name);
					path ??= next;
				}
				queue.push(next);
			}
		}
		return { reached, path };
	};

	const shipped = walk((parent) => !parent.Krate.kind);
	const { path } = shipped.path ? shipped : walk(() => true);
	let reaches = "only tests or the build";
	if (shipped.reached.has("muxmultitool-server")) reaches = "server and desktop app";
	else if (shipped.reached.size > 0) reaches = "desktop app";
	return { reaches, path: path ? path.map((node) => code(node.Krate.name)).join(" → ") : "unknown" };
}

// --- npm audit --------------------------------------------------------------

/** Reports what `--audit-level=high` fails on; lower severities are only counted. */
function npmAudit(output) {
	const report = parseLine(output);
	if (!report.vulnerabilities) {
		return unfinished("npm audit", [report.message ?? report.error?.summary, report.error?.detail, report.raw]);
	}
	const packages = JSON.parse(readFileSync(lockFile, "utf8")).packages;
	const importers = npmImporters(packages);

	// One row per advisory: the same one is often reported for several packages of a project.
	const advisories = new Map();
	const fixes = new Set();
	const stuck = new Set();
	for (const { name, via, nodes, fixAvailable } of Object.values(report.vulnerabilities)) {
		const serious = via.filter((advisory) => isSerious(advisory.severity));
		for (const advisory of serious) {
			const row = advisories.get(advisory.url) ?? { ...advisory, packages: [], direct: new Set(), shipped: false };
			advisories.set(advisory.url, row);
			for (const node of nodes) {
				row.packages.push(`${name} ${packages[node]?.version ?? ""}`.trim());
				row.shipped ||= !packages[node]?.dev;
				for (const direct of npmDirect(node, importers)) row.direct.add(direct);
			}
		}
		if (serious.length === 0) continue;
		if (fixAvailable === true) fixes.add("npm audit fix");
		else if (fixAvailable) fixes.add(`npm install ${fixAvailable.name}@${fixAvailable.version}${fixAvailable.isSemVerMajor ? " # breaking change" : ""}`);
		else stuck.add(name);
	}
	if (advisories.size === 0) return unfinished("npm audit", ["no high or critical advisory in the report"]);

	const rows = [...advisories.values()].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1));
	const lines = [
		`\`npm audit\` found ${count(rows, "high or critical advisory", "high or critical advisories")} in \`web/package-lock.json\`.`,
		"",
		"### Advisories",
		"",
		...table(
			["Severity", "Advisory", "Installed", "Vulnerable", "Reaches", "Comes in through"],
			rows.map((row) => [
				row.severity,
				`[${row.url.split("/").pop()}](${row.url}): ${text(row.title)}`,
				unique(row.packages).map(code).join("<br>"),
				code(row.range),
				row.shipped ? "the web app" : "only tests or the build",
				[...row.direct].map(code).join(", ") || "unknown"
			])
		)
	];
	const { low = 0, moderate = 0 } = report.metadata?.vulnerabilities ?? {};
	if (low + moderate > 0) {
		lines.push("", `Not listed: ${low + moderate} packages with only low or moderate advisories. \`npm audit\` shows them.`);
	}
	lines.push("", "### What to do", "");
	if (fixes.size > 0) {
		lines.push(
			"Update the packages, check again and commit `package.json` and `package-lock.json`:",
			"",
			"```sh",
			"cd web",
			...[...fixes].sort(),
			"npm audit --audit-level=high",
			"npm run ci",
			"```"
		);
	}
	if (stuck.size > 0) {
		lines.push(
			"",
			`npm knows no fix for ${list([...stuck].map(code))}. Replace the package that brings it in, or force a fixed version with \`overrides\` in \`web/package.json\`.`
		);
	}
	return lines.join("\n");
}

function isSerious(severity) {
	return severity === "high" || severity === "critical";
}

/** Which installed packages depend on each installed package, by their path in the lock file. */
function npmImporters(packages) {
	const importers = new Map();
	for (const [from, entry] of Object.entries(packages)) {
		const names = Object.keys({
			...entry.dependencies,
			...entry.optionalDependencies,
			...entry.peerDependencies,
			...(from === "" ? entry.devDependencies : {})
		});
		for (const name of names) {
			// Node's lookup: the closest node_modules folder on the way up.
			for (let folder = from; ; folder = folder.slice(0, Math.max(0, folder.lastIndexOf("/node_modules/")))) {
				const path = `${folder ? `${folder}/` : ""}node_modules/${name}`;
				if (packages[path]) {
					importers.set(path, [...(importers.get(path) ?? []), from]);
					break;
				}
				if (!folder) break;
			}
		}
	}
	return importers;
}

/** The entries of package.json that bring in an installed package (itself when it is one). */
function npmDirect(node, importers) {
	const direct = new Set();
	const seen = new Set([node]);
	for (const queue = [node]; queue.length > 0;) {
		const path = queue.shift();
		const from = importers.get(path) ?? [];
		if (from.includes("")) {
			direct.add(path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length));
			continue;
		}
		for (const importer of from) {
			if (!seen.has(importer)) {
				seen.add(importer);
				queue.push(importer);
			}
		}
	}
	return direct;
}

// --- Markdown ---------------------------------------------------------------

/** The check failed without a finding: no network, a broken lock file, a tool error. */
function unfinished(command, messages) {
	const log = messages.filter(Boolean).slice(-15).join("\n").replaceAll("```", "'''").slice(-3000);
	return [
		`\`${command}\` failed without reporting an advisory, so this is most likely a problem with the check itself (the network, the registry or the lock file). Run the workflow again and look at the run log if it keeps failing.`,
		...(log ? ["", "```text", log, "```"] : [])
	].join("\n");
}

function table(header, rows) {
	return [header, header.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`);
}

/** Text from an advisory, safe in a table cell: no new columns, HTML or mentions. */
function text(value) {
	return String(value).replace(/\s+/g, " ").replaceAll("|", "\\|").replaceAll("<", "&lt;").replaceAll("@", "@<!-- -->");
}

function code(value) {
	return `\`${String(value).replaceAll("`", "'").replaceAll("|", "\\|")}\``;
}

function count(items, one, many) {
	return items.length === 0 ? "" : `${items.length} ${items.length === 1 ? one : many}`;
}

function list(items) {
	return items.filter(Boolean).join(", ").replace(/, ([^,]*)$/, " and $1");
}

function unique(items) {
	return [...new Set(items)];
}
