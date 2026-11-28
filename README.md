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
