[![make.fun · u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![rank](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/TvvT0712-nb/memory-systems-challenge/rank.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![reward](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/TvvT0712-nb/memory-systems-challenge/reward.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)

# memeval 记忆检索系统

参赛作品：Memory Systems Challenge: Beat the Baselines on memeval
（u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7）。

`main.ts` 是一个完全自包含的词汇检索系统（Node.js 22，标准库 only，
无网络、无模型调用、无外部依赖），逐 case 读取 `/input/<id>.in`，
输出 ranked evidence ids 到 `/output/<id>.out`。

## 做法

1. **资格过滤**：严格按 memeval 的 gold rule 过滤事件——只保留提问者本人
   的、未被取代/归档、未解决、非开放问题、未固定（pinned）、scope 不是
   `user:universal`、且 scope 与查询 scope 共享 domain 的事件
   （无 scope 的事件属于所有 scope）。gold 只可能来自这个集合。
2. **BM25 排序**：加权词袋——正文 x1、canonical_name x3、aliases x3。
   查询词命中 canonical_name 或 alias 是强信号（例如 `k8s` → kubernetes、
   `GHA` → github_actions、`DLQ` → dead letter queue）；多词 alias
   只有全部词都出现才计分。
3. **克制的模糊匹配**：处理拼写错误——单个 Damerau 编辑（漏字母或
   相邻换位）或共享前缀，且词长 ≥ 5；长词再加 trigram 重叠。
   正文模糊匹配权重很小，单个拼写错误撑不起一个 case。
4. **空结果规则**：空白查询、无合格事件、最高分低于阈值（1.5），
   或最高分事件匹配的查询词少于 2 个且无名称匹配时，返回 `[]`。
   只有被 pinned / 取代 / 开放问题 / 他人 / 其他 domain 的事件能回答
   的查询，正确答案就是 `[]`。
5. **地点问题兜底**：`which city / where do I live` 类查询在无词汇匹配时，
   取含大写专有名词（非星期/月份名）的合格事件；问证件号码等标识符
   且无匹配时仍返回 `[]`。

输出是输入的纯函数：按分数降序、sequence 升序确定性排序，两次运行
字节完全一致；单 case 运行约 0.25 秒，远低于 0.9 秒上限。

## 本地成绩（75 个 PMB dev cases + 2 个 brief 例子，共 77 个）

用 kit 自带的 checker 逐 case 验证：

| 系统 | 通过 |
| --- | --- |
| 本作品 | **74 / 77**（hit 44/44，empty 30/33） |
| bm25 baseline | 48 / 77（hit 34/44，empty 14/33） |
| null baseline | 33 / 77 |
| recent baseline | 11 / 77 |
| fullcontext baseline | 0 / 77（返回全部 id，超 top_k，无效） |

未通过的 3 个均为 gold 为空但系统返回了非空答案的 case
（dev-042、dev-055、dev-069），属于词汇层面与 gold 模式无法区分的
边界情况；已确认不是实现 bug。

## 运行

```sh
node main.ts            # 沙箱模式：读 /input/*.in，写 /output/*.out
node main.ts in.json out.json   # 本地调试：指定输入输出
```

## 安全

无网络访问、无 `eval` / `Function` / 动态 import、不读环境变量或密钥、
无路径遍历（输出路径由输入文件名 basename 派生）、运行时间有界
（输入规模有限，无无界循环/递归）、输出确定、异常时回退到 `[]`
而不是崩溃。
