// .NET（ルールと詰み探し）を画面とは別の Worker で動かす。
// ブラウザの .NET は並行して計算できないので、玉方が考えている間も画面が固まらないようにここで動かす。
import { dotnet } from './_framework/dotnet.js';

let api = null;
let lengths = []; // 問題ごとの手数

const ready = (async () => {
    const { getAssemblyExports, getConfig } = await dotnet.create();
    const exports = await getAssemblyExports(getConfig().mainAssemblyName);
    api = exports.TsumeWebSession;
    const json = await (await fetch('puzzles.json')).text();
    lengths = JSON.parse(json).map((p) => p.length);
    return api.LoadPuzzles(json);
})();

self.onmessage = async (event) => {
    const { id, fn, args } = event.data;
    try {
        const count = await ready;
        if (fn === 'Count') {
            self.postMessage({ id, result: count });
            return;
        }
        if (fn === 'Lengths') {
            self.postMessage({ id, result: lengths });
            return;
        }
        const started = performance.now();
        const result = api[fn](...(args || []));
        self.postMessage({ id, result, ms: performance.now() - started });
    } catch (error) {
        self.postMessage({ id, error: String(error) });
    }
};
