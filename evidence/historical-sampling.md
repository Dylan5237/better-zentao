# 历史 PM 采样边界摘录

下列摘录只核对调用范围、计时单位和计数方法。原脚本中涉及账户、登录、网络目的地、业务内容及本机环境的部分未收录。各片段不是一套可连网执行的脚本。研究分支的三路线完整程序见 [实验索引](../experiments.md)。

## 服务调用，按模块汇总当月计划

文件 `trace-plan.mjs`，原文件 SHA-256 为 `ec341d3340a6e4ccf1eceb7d0974bca2ec1737a644df5cc4f269d046e4c58ccc`

L37

```js
const result = await service.getPlanProgress({ view: "plan", month: "2026-12", groupBy: "module" });
```

## 历史门户调用和计时，计时从发起请求前开始

文件 `capture-plan.mjs`，原文件 SHA-256 为 `152524f555d0ee053fc002866349503632d388f04553dd89393f87e4245bd782`

L25

```js
  const started = Date.now();
```

L36

```js
  return { status: response.status, data, elapsed: Date.now() - started };
```

L44–50

```js
const result = await send("POST", "/api/call", {
  role: "PM",
  tool: "get_plan_progress",
  input: { view: "plan", month: "本月", groupBy: "module" },
  month,
  readMode: "default",
});
```

L61–63

```js
      elapsed: result.elapsed,
      completeness: report.completeness,
      gaps: report.gaps,
```

## 本地回看分开统计两个日志区间，原文不随证据公开

文件 `review-history.py`，原文件 SHA-256 为 `020778edbf514a7cc2652dd90a53aadc2e06cb0ce1218dce1de9ee597fe91110`

L8–25

```python
def extract(name,tail=False):
 p=w/name
 paths,ms=collections.Counter(),collections.Counter()
 parsed=[]
 for line in p.read_text(encoding='utf-8-sig').splitlines():
  try:x=json.loads(line)
  except ValueError:continue
  if isinstance(x,dict) and x.get('pathTemplate') and 'durationMs' in x:parsed.append(x)
 pos=max(i for i,x in enumerate(parsed) if x['pathTemplate']=='/api.php/v1/tokens') if tail else 0
 allowed={'/api.php/v1/'+p for p in ['tokens','user','executions','products/{id}/plans','products/{id}/bugs','stories/{id}','executions/{id}/tasks']}|{'/api.php/v2/productplan/view'}
 for row in parsed[pos:]:
  path=row['pathTemplate']
  assert path in allowed
  paths[path]+=1
  ms[path]+=row['durationMs']
 return {'sha256':digest(p),'subset':'last login through end, structured HTTP records only' if tail else 'all structured HTTP records','startIndex':pos,'count':sum(paths.values()),'requests':paths,'sumOfLoggedDurationMsByTemplate':ms,'sumMs':sum(ms.values())}
a=extract('logs/trace-plan.err')
b=extract('logs2/server-err.log',True)
```

## 独立构造的 L3 个数变化组，仅核对调用结构

文件 `review-contract.mjs`，原文件 SHA-256 为 `b3f9e61175ae8b38e114954629fa9d6e7fb58b27e8e378f53ffe5cb2fa6b41a8`

L151–156

```js
record.requestCounts=[];
for(const number of [1,12,128]){
 for(const route of ['native','A']){
  record.requestCounts.push(await testService({route,number}));
 }
}
```
