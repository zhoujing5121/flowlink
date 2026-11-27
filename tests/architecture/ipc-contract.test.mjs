/**
 * IPC 契约快照测试（openspec: refactor-module-decoupling-and-layout，设计 D13）。
 *
 * 守住的契约：preload 暴露的 invoke 通道（50）、事件白名单（14）与 API 分组形状
 * 在主进程拆分前后完全不变——渲染层与主进程以这些字面量为唯一协议。
 *
 * 提取方式（3.1 起）：invoke 通道与事件白名单从 electron/ipc/channels.ts 常量
 * 解析（协议的唯一来源）；API 分组形状（方法名）仍从 preload.ts 的对象结构提取。
 * 有意的契约变更必须更新常量与快照并同步 preload 与主进程两侧。
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, test } from "node:test";

const CHANNELS_PATH = "electron/ipc/channels.ts";
const PRELOAD_PATH = "electron/preload.ts";
const SNAPSHOT_PATH = "tests/architecture/snapshots/ipc-channels.json";

/**
 * 从 channels.ts 源文本解析 { invokeChannels, events }：
 * INVOKE_CHANNELS 按「分组键 → 方法键: 通道字面量」两层结构逐行提取；
 * EVENT_WHITELIST 引用 EVENTS 的键，展开为通道字面量（保持白名单顺序）。
 */
function extractContractFromConstants(source) {
	const lines = source.split(/\r?\n/);
	const invokeChannels = {};
	let group = null;
	const eventsByName = {};
	const whitelistOrder = [];
	let section = null; // 'invoke' | 'events' | 'whitelist'
	for (const line of lines) {
		if (/export const INVOKE_CHANNELS = \{/.test(line)) {
			section = "invoke";
			continue;
		}
		if (/export const EVENTS = \{/.test(line)) {
			section = "events";
			continue;
		}
		if (/export const EVENT_WHITELIST = \[/.test(line)) {
			section = "whitelist";
			continue;
		}
		if (section === "invoke") {
			const groupMatch = line.match(/^\t(\w+): \{$/);
			if (groupMatch) {
				group = groupMatch[1];
				invokeChannels[group] = [];
				continue;
			}
			const channelMatch = line.match(/^\t\t(\w+): '([a-zA-Z]+:[a-zA-Z]+)',$/);
			if (channelMatch && group) invokeChannels[group].push(channelMatch[2]);
			continue;
		}
		if (section === "events") {
			const eventMatch = line.match(/^\t(\w+): '([a-zA-Z]+:[a-zA-Z]+)',$/);
			if (eventMatch) eventsByName[eventMatch[1]] = eventMatch[2];
			continue;
		}
		if (section === "whitelist") {
			const refMatch = line.match(/^\tEVENTS\.(\w+),$/);
			if (refMatch) whitelistOrder.push(eventsByName[refMatch[1]]);
		}
	}
	return { invokeChannels, events: whitelistOrder };
}

/** 从 preload.ts 源文本提取 { apiShape }（分组键 → 方法名声明顺序）。 */
function extractApiShapeFromPreload(source) {
	const lines = source.split(/\r?\n/);
	const apiShape = {};
	let group = null;
	for (const line of lines) {
		const groupMatch = line.match(/^\t(\w+): \{$/);
		if (groupMatch) {
			group = groupMatch[1];
			apiShape[group] = [];
			continue;
		}
		if (!group) continue;
		const method = line.match(/^\t\t(\w+):/);
		if (method && !/^\t\t(const|return|if)\b/.test(line)) apiShape[group].push(method[1]);
	}
	return { apiShape };
}

describe("IPC 契约快照", () => {
	test("invoke 通道、事件白名单与 API 分组形状与快照一致", () => {
		const constants = extractContractFromConstants(readFileSync(CHANNELS_PATH, "utf8"));
		const { apiShape } = extractApiShapeFromPreload(readFileSync(PRELOAD_PATH, "utf8"));
		let snapshot;
		try {
			snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
		} catch {
			const actual = { ...constants, apiShape };
			writeFileSync(SNAPSHOT_PATH + ".actual", JSON.stringify(actual, null, 2) + "\n");
			assert.fail(`快照缺失或不可读；已生成 ${SNAPSHOT_PATH}.actual，确认后复制为正式快照`);
		}
		const actual = { ...constants, apiShape };
		let mismatch = "";
		for (const key of ["invokeChannels", "apiShape", "events"]) {
			if (JSON.stringify(snapshot[key]) !== JSON.stringify(actual[key])) {
				mismatch += `${key} 变化：\n  快照: ${JSON.stringify(snapshot[key])}\n  实际: ${JSON.stringify(actual[key])}\n`;
			}
		}
		if (mismatch) {
			writeFileSync(
				SNAPSHOT_PATH + ".actual",
				JSON.stringify(actual, null, 2) + "\n",
			);
			assert.fail(`IPC 契约变化（还原改动，或确认后用 .actual 更新快照并同步主进程两侧）：\n${mismatch}`);
		}
	});

	test("契约规模不变：50 个 invoke、14 个事件", () => {
		const constants = extractContractFromConstants(readFileSync(CHANNELS_PATH, "utf8"));
		const invokeTotal = Object.values(constants.invokeChannels).flat().length;
		assert.equal(invokeTotal, 50, `invoke 通道数应为 50，实际 ${invokeTotal}`);
		assert.equal(constants.events.length, 14, `事件白名单应为 14，实际 ${constants.events.length}`);
	});
});
