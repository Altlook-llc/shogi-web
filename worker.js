// .NET（ルールと詰み探し）を画面とは別の Worker で動かす。
// ブラウザの .NET は並行して計算できないので、玉方が考えている間も画面が固まらないようにここで動かす。
import { dotnet } from './_framework/dotnet.js';

let api = null;
let lengths = { q: [], s: [] }; // 問題ごとの手数（「次の問題へ」で選ぶのに使う）。s は SNS のページのときだけ
// ?set=s のときは SNS 用の問題（s/番号）。ふだんは q/番号 の問題
const forSns = new URLSearchParams(self.location.search).get('set') === 's';

const ready = (async () => {
    const { getAssemblyExports, getConfig } = await dotnet.create();
    const exports = await getAssemblyExports(getConfig().mainAssemblyName);
    api = exports.TsumeWebSession;
    const json = await (await fetch('puzzles.json')).text();
    lengths.q = JSON.parse(json).map((p) => p.length);
    if (!forSns) return api.LoadPuzzles(json);
    const snsJson = await (await fetch('sns_puzzles.json')).text();
    lengths.s = JSON.parse(snsJson).map((p) => p.length);
    return api.LoadPuzzles(snsJson);
})();

self.onmessage = async (event) => {
    const { id, fn, args } = event.data;
    try {
        const count = await ready;
        if (fn === 'Count') {
            self.postMessage({ id, result: count });
            return;
        }
        // Lengths は q の配列のまま（前の版の main.js が残っていても動くように）。SNS の手数は SnsLengths で別に返す
        if (fn === 'Lengths' || fn === 'SnsLengths') {
            self.postMessage({ id, result: fn === 'Lengths' ? lengths.q : lengths.s });
            return;
        }
        const started = performance.now();
        const result = api[fn](...(args || []));
        self.postMessage({ id, result, ms: performance.now() - started });
    } catch (error) {
        self.postMessage({ id, error: String(error) });
    }
};
