# 跨馆移交素材卷时收敛实际文件权限

这里保存本机演练用的合成观测。标识、内容和回执只对应本地样本。

## 资料与字段

`fixtures/observations.json` 保存各来源的观测、目录或回执。演练中的时钟与机器墙钟无关。条目未给时间时属于输入的起始状态。不同来源给出的回执只描述各自看到的事实。

样本是 POSIX ACL 的有限本地模型。dirs 给路径、所属组、访问 ACL 和默认 ACL。files 给路径、inode、属主、组、访问 ACL 和内容修订。ACL 项 u:身份、g:组、owner、group、mask、other 对应 rwx 子集。目录 x 是遍历条件。inode 与 volume 联合标识文件对象，本包一个卷。
receipts 给原料或来自现场的观测，membership 是替换组成员的观测，link 是同卷新增路径。申请中的 allow 与 deny 三元组分别为身份、路径、操作。
当前目录属主见 dirOwners，根目录仅给 rootTraversal 中的模拟使用者进入，不建模特权绕过。身份按 POSIX 访问 ACL 顺序判断，命名用户及组权限会受掩码限制。/new/draft 与 /old/draft 指同一 inode，路径本身没有一份可单独修改的文件 ACL。copy-return 记录源 inode、新 inode 及其复制观察到的内容修订。

## 本地读取

使用 Node.js 22.23.4，依赖 Node.js 自带模块。

```sh
npm ci --offline --ignore-scripts
npm test
npm run inspect
```

资料查看命令输出各顶层资料项的记录数量。其可选参数是另一个 JSON 观测文件的路径。测试检查合成样本的关系与读取；资料查看不向真实设备或存储提交处置操作。

## 移交演练

`src/` 是本地卷移交工具，`npm run drill` 在合成观测上执行演练并打印计划、回执处理与终态。`node tools/drill.mjs 资料.json 使用者 路径 read|write|traverse` 让维护员查询某使用者在具体路径上的实际能力、对象是否已实际移交，以及哪条承诺让剩余操作待处理。

- 身份权限按 owner、命名用户、组类（拥有组与命名组，受掩码限制）、other 顺序求值，目录逐层需要 x，根目录只放行 rootTraversal 名单。
- 权限只挂在 inode 上。link 观测新增的路径沿用 inode 现有 ACL，不生成新路径权限；计划只产出按 inode 的操作，不按路径批量改权限。
- 申请中保留读与写入落在同一 inode 时分离工作副本；可共用时才做 inode 级授权，且写入前预检禁止范围与已确认承诺。
- 副本交付前核对源 inode 身份与内容修订：copy-return 观测修订落后于源最新已知修订时不交付，对应承诺保持待处理。新副本的初始 ACL 取自所在目录的默认 ACL。
- 回执按时间处理：link 与 membership 触发重新判断，已确认且仍安全的部分继续可用；撤回按差异进行，后来的独立授权不被旧权限表覆盖。
