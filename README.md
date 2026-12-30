# 影视仓（yingshicang）· WhaleLife 插件

WhaleLife 的在线观影插件：聚合采集站搜索电影/剧集/综艺/动漫 → m3u8/mp4 代理播放（hls.js），并让 AI 和你一起看：自动学习剧情笔记、按你的观看进度“准点”发弹幕评论。

## 安装

1. 把本仓库文件（`plugin.yaml`、`index.ts`、`views/`）复制到 WhaleLife 安装目录下的 `plugins/yingshicang/`（目录名与 `plugin.yaml` 里的 id 一致）。
2. 重启 WhaleLife（插件目录只在启动时扫描）。
3. 日志出现「影视仓插件已加载」，控制台导航里出现「影视仓」。
4. 直接访问：`http://127.0.0.1:9270/plugins/yingshicang/`

浏览器需能访问 hls.js 直链；`views/hls.min.js` 已随仓库自带，无需联网加载 CDN。

## 入口

- 播放入口：`http://127.0.0.1:9270/plugins/yingshicang/`（控制台导航里的「影视仓」，或设置面板里的影视仓设置页）
- 聊天里也可以直接问 AI：「帮我找一下流浪地球」「你从看过的片子里学到了什么」——对应工具 `yingshicang_search` / `yingshicang_knowledge`

## 用法

1. 打开页面 → 输入片名 → 搜索（自动用上缓存的线路/采集站，首次约 10~40 秒，之后即时）。
2. 点结果卡片 → 选线路（`selFrom`）→ 点剧集开始播放。
3. 页面上的设置区（开关与滑杆即改即存）：
   - **让 AI 一起看**（`aiWatch`）：总开关
   - **AI 发弹幕**（`aiComment`）/ **AI 学习剧情**（`aiLearn`）
   - **AI 模型**（`aiModel`，留空 = 鲸鲸当前对话模型）
   - **AI 延迟**（`aiLatencySec`，秒）与按模型单独设延迟（`modelLatency`：`{模型id: 秒}`，优先于统一延迟）
   - **弹幕间隔**（`commentEverySec`）、**弹幕字号**（`danmakuFontSize`）、**弹幕位置**（`danmakuTop`%，也可直接拖动弹幕层上的把手）、**多轨道随机**（`danmakuLaneRandom`）
   - **线路缓存时长**（`sourcesTtlMin`，默认 360 分钟）

## AI 进度为什么领先观众

AI 出弹幕要花时间（不同模型从 1 秒到几十秒不等）。页面在观众进度 `t` 时发起请求：

```
dueTime = t + L      // L = 该模型的延迟（modelLatency[model] 或 aiLatencySec）
```

AI 生成的这条弹幕会绑在 `dueTime` 这个时间点上：只有播放器真正播到 `dueTime`（即观众进度到了那一刻）才放出这条弹幕，所以它“看上去”刚好出现在 AI 说那句话的剧情时刻，而实际上 AI 是提前 `L` 秒就开始“想”了。页面上「AI 观看进度 / 观众 / 领先 Xs」就是这个领先量；跳转进度条时尚未到点的弹幕会被丢弃。

## 投到「家」里的电视（联动 home 插件）

播放页线路选择旁有 **「📺 投到家里的电视」**：把当前剧集投到 WhaleLife「家」（home）插件客厅里的 3D 电视上播放。

- 前端点按钮后：读取 `/plugins/home/furniture` 找到电视家具（按 `device==='tv'` 或名字含“电视/TV”识别）→ 把影片登记进 `/plugins/home/media-shelf` 片单（片名/剧集/简介，电视面板和住户陪看都会用）→ 向 `/plugins/home/room-state` 发 `tv-open`（必要时）+ `tv-tune`，把电视换到 `http://127.0.0.1:9270/plugins/yingshicang/api/proxy?url=<剧集 m3u8>`。
- 「家」的电视原本用原生 `<video>`，播不了 m3u8。因此需要给 `home/web/living-player.mjs` 打一个小补丁：`kind==='direct'` 且 URL 含 `m3u8` 时，按需加载本插件的 `hls.min.js`（同源）并用 hls.js 播放；`clear()` 时销毁实例。补丁见本仓库 `patches/home-living-player-hls.patch`（`git apply` 到 home 插件目录；如「家」插件升级覆盖了该文件，需要重新应用）。
- 之后打开控制台左侧的「家」，客厅电视会自行开机并播放；AI 住户的「陪看」（视觉/字幕/弹幕）同样适用于投屏内容。

## 线路发现

线路来自多仓（游魂多仓、游魂仓群、小盒子多仓、拾光多仓等），只保留可直接播放的 m3u8/mp4/flv/ts 直链，结果缓存到 `data/sources.json`（默认 6 小时）。

## 数据文件（`plugins/yingshicang/data/`，已 gitignore）

- `config.json`：设置项（即改即存）
- `sources.json`：线路/采集站缓存
- `learned.json`：AI 学习笔记（去重、7 天缓存、最多 300 条）

## 接口（`/plugins/yingshicang`）

`GET /api/state` · `POST /api/config` · `GET|POST /api/sources`（POST=强制刷新）· `GET /api/search?wd=&site=` · `GET /api/detail?site=&id=` · `GET /api/proxy?url=` · `POST /api/ai/comment` · `POST /api/ai/learn` · `GET /api/learned`

## 说明

- 采集站与线路均来自第三方公开资源，仅作技术研究与个人学习用途；内容版权归原站所有。
- 代理接口 `/api/proxy` 仅在本机控制台使用，会转发任意 url（含 CORS 放行），请勿将控制台暴露到公网。

## License

MIT
