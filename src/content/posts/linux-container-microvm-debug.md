---
author: Duang
pubDatetime: 2026-12-12T18:04:00+08:00
title: Linux 学习笔记（四）：容器、微虚拟机与排障
featured: false
draft: false
tags:
  - Linux
description: 云端 Agent 的每个任务都跑在一个容器或微虚拟机里。本文先拆开容器的组成：namespace、cgroup v2、overlayfs 分层和安全配置，再讲 gVisor 与 Firecracker 两条强隔离路线、快照与冷启动、云端沙箱的网络与凭据设计，最后整理一套分层排障方法，并复盘五类典型故障。所有实验都在容器里真实跑过。
---

> <strong>系列总览（共 4 篇）</strong>
> ① 进程、文件描述符与缓冲　② 终端与 PTY　③ 本地沙箱：bwrap 与 socat（上一篇）　④ 容器、微虚拟机与排障（本篇）

> 本篇想弄清四个问题：一个容器由哪几种内核机制拼成；cgroup v2 怎样限制内存、进程数和 CPU，超限之后分别会发生什么；容器、gVisor 和微虚拟机在隔离强度上差在哪里；以及 Agent 的命令在沙箱里失败时，应当按什么顺序去找证据。

实验环境：Mac 上的 OrbStack，Debian 12 容器，内核 `7.2.12-orbstack`，aarch64，cgroup v2。需要创建 cgroup 子组和 namespace 的实验使用 `docker run --rm --privileged linux-lab bash -c '...'`，镜像里预装了 strace、procps、iproute2、util-linux、bubblewrap、socat、python3 等工具。文中贴出的输出都来自真实运行，只做了裁剪。

## 开篇：三条没有堆栈的失败

把 Agent 放到云端执行任务以后，下面三种失败出现得最频繁。

第一种，Agent 执行 `npm test`，几分钟后日志的最后一行是 `Killed`，退出码 137，前面没有任何异常堆栈。Agent 读到这个结果，通常会判断为测试不稳定，于是重跑一次，得到同样的结果。

第二种，Agent 执行 `curl https://registry.example.com/...` 或者 `pip install`，得到 `Could not resolve host`。它会尝试换一个镜像源，或者修改 `/etc/resolv.conf`，问题依然存在。

第三种，Agent 启动 dev server 时被告知 3000 端口已被占用，但执行 `ps` 和 `ss -tlnp` 都找不到占用端口的进程。

这三条失败有一个共同点：报错信息本身几乎不包含原因。第一条的原因在 cgroup 的内存计数里，第二条的原因在 network namespace 和出口代理上，第三条的原因在于执行检查命令的进程和监听端口的进程不在同一个 network namespace 里。换句话说，它们分别落在资源、网络和隔离三个不同的层次上，而 Agent 在命令输出这一层是看不到这些层次的。

本篇的核心主张只有一句：

<strong>容器不是一种新的隔离原语，而是 namespace、cgroup、分层根文件系统和安全配置这几种内核机制的组合；排障的第一步，是判断问题落在哪一层，再到那一层的接口文件里读证据。</strong>

前三篇分别讲了进程与缓冲、终端与 PTY、本地沙箱。本篇把视角从一台开发者的机器移到云端：先把容器拆开，再看比容器更强的两种隔离方式，最后整理一套可以照着执行的排障方法。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-container-boxes.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">箱子叠箱子</span>
  </div>
  <p class="duang-whisper-body">Killed 两个字是内核留的便条，真正的信在 memory.events 里。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

## 一、容器由什么组成

### 1.1 四种机制，各管一件事

在 Linux 上，内核里并不存在一个叫做容器的对象。我们平时说的容器，是一个普通进程在启动时被放进了以下四种机制里：

- <strong>namespace</strong> 决定进程看得见什么：自己的 PID 编号、自己的网卡和路由表、自己的挂载树、自己的主机名。上一篇已经逐一讲过这些 namespace。
- <strong>cgroup</strong> 决定进程用得了多少：内存上限、进程数上限、CPU 时间配额、磁盘 IO 带宽。
- <strong>根文件系统</strong> 决定进程运行在什么样的文件环境里。容器镜像由多个只读层组成，运行时用 overlayfs 叠成一个可写的根目录。
- <strong>安全配置</strong> 决定进程能做哪些危险的事：丢掉大部分 capabilities，加载 seccomp 过滤器，屏蔽 `/proc` 下的敏感路径。

```mermaid
flowchart LR
  P["容器进程<br/>普通的 Linux 进程"]
  NS["namespace<br/>pid · net · mnt · uts · ipc · cgroup"]
  CG["cgroup v2<br/>memory.max · pids.max · cpu.max"]
  FS["根文件系统<br/>镜像只读层 + overlayfs 可写层"]
  SEC["安全配置<br/>capabilities · seccomp · maskedPaths"]
  P --- NS
  P --- CG
  P --- FS
  P --- SEC
  K["同一个宿主内核"]
  NS --> K
  CG --> K
  FS --> K
  SEC --> K
```

这张图里最重要的是最下面那个节点：四种机制都由同一个宿主内核实现，容器进程发出的每一个系统调用都直接进入这个内核。这一点决定了容器的隔离上限，第四节会专门讨论。

### 1.2 OCI 规范与调用链

为了让不同的工具能够互相替换，容器的格式和运行方式由 [OCI（Open Container Initiative）](https://github.com/opencontainers/runtime-spec) 统一规定。其中运行时规范的定义很朴素：一个容器就是一个 bundle 目录，里面有一个 `rootfs/` 和一份 `config.json`，后者描述要执行的进程、要创建的 namespace、要写入的 cgroup 限制、要保留的 capabilities 和要加载的 seccomp 规则。规范还定义了容器的四个状态：`creating`、`created`、`running` 和 `stopped`，其中 `create` 和 `start` 是两个独立的操作，资源先建好，用户程序后执行。

Docker 并不直接创建容器。它的调用链是：`dockerd` 把请求交给 containerd，containerd 为每个容器启动一个 `containerd-shim-runc-v2` 进程，shim 再调用 [runc](https://github.com/opencontainers/runc)。runc 读取 `config.json`，完成 namespace、cgroup、挂载和安全配置，执行用户程序，然后自己退出。容器进程从此由 shim 看管，shim 负责收集退出码和转发标准输入输出。

```mermaid
sequenceDiagram
  participant CLI as docker CLI
  participant D as dockerd
  participant C as containerd
  participant S as containerd-shim-runc-v2
  participant R as runc
  participant P as 容器进程
  CLI->>D: docker run
  D->>C: 创建容器（镜像层 + 配置）
  C->>C: 准备 overlayfs 快照，生成 OCI bundle
  C->>S: 启动 shim
  S->>R: runc create（读 config.json）
  R->>R: clone/unshare 建 namespace，写 cgroup，挂载 rootfs，降权，加载 seccomp
  R->>P: exec 用户程序
  R-->>S: runc 退出
  S->>S: 等待容器进程，记录退出码
```

这条调用链可以在宿主的 PID namespace 里直接看到。下面先在 OrbStack 里启动一个 `sleep 120` 容器，再用一个 `--pid=host` 的特权容器去看它的父进程：

```bash
docker run -d --name chain linux-lab sleep 120
docker run --rm --pid=host --privileged linux-lab bash -c '
  P=$(pgrep -f "^sleep 120" | head -1)
  ps -o pid,ppid,comm -p $P
  ps -o pid,ppid,args -p $(ps -o ppid= -p $P)
  ls -l /proc/$P/ns | awk "{print \$9,\$11}"'
```

```text
    PID    PPID COMMAND
  11916   11900 sleep
    PID    PPID COMMAND
  11900       1 /usr/local/bin/containerd-shim-runc-v2 -namespace moby -id 51cffa5f810f...
cgroup cgroup:[4026532620]
ipc ipc:[4026532618]
mnt mnt:[4026532616]
net net:[4026532621]
pid pid:[4026532619]
time time:[4026532719]
user user:[4026531837]
uts uts:[4026532617]
```

`sleep` 的父进程就是 shim，runc 已经不在进程树里。namespace 一栏也值得细看：cgroup、ipc、mnt、net、pid、uts 都是新建的编号，`user` 却是 `4026531837`，这是初始 user namespace 的编号。这意味着在默认配置下，容器里的 root 就是宿主上的 root，只是被 capabilities 和 seccomp 削去了大部分能力。Docker 的 `userns-remap` 和 rootless 模式可以改变这一点，但它们都不是默认值。

### 1.3 直接用 runc 跑一个容器

为了确认 Docker 在 runc 之上并没有额外的魔法，可以绕过 Docker，直接用 runc 和一个手工准备的 bundle 启动容器。实验在特权容器里安装 Debian 12 自带的 runc 1.1.5，把 busybox 复制进 `rootfs/bin`，再用 `runc spec` 生成默认配置：

```bash
mkdir -p /b/rootfs/bin && cd /b
cp /bin/busybox rootfs/bin/
for c in sh ls ps id hostname cat; do ln -s busybox rootfs/bin/$c; done
runc spec          # 生成默认 config.json
runc run demo1
```

默认配置里创建的 namespace 是 `pid, network, ipc, uts, mount, cgroup`，没有 user namespace；capabilities 的 bounding 集合只保留了 `CAP_AUDIT_WRITE`、`CAP_KILL` 和 `CAP_NET_BIND_SERVICE` 三项；`maskedPaths` 屏蔽了 `/proc/acpi`、`/proc/kcore` 等路径。然而第一次运行失败了：

```text
exec /bin/sh: no such file or directory
```

`/bin/sh` 明明存在，报错却说找不到文件。原因在于 Debian 的 busybox 是动态链接的，ELF 头里写着它需要的动态加载器：

```text
$ readelf -l rootfs/bin/busybox | grep interpreter
Requesting program interpreter: /lib/ld-linux-aarch64.so.1
```

内核执行 `execve` 时，要先打开这个加载器；新的根文件系统里没有 `/lib/ld-linux-aarch64.so.1`，`execve` 就返回 `ENOENT`，而错误信息里只有被执行的文件名。把 `ldd` 列出的 `libc.so.6`、`libresolv.so.2` 和加载器复制进 rootfs 之后，再次运行：

```text
pid=1
runc
bin
dev
lib
proc
sys
```

进程在新的 PID namespace 里是 1 号，主机名是 runc 默认写入的 `runc`，根目录只有我们放进去的几个目录。这个 `no such file or directory` 的故障在精简镜像（例如基于 Alpine 的 musl 镜像里放了一个 glibc 编译的二进制）里很常见，排查时应当先看 ELF 的 interpreter，而不是怀疑路径写错了。

<details class="marginalia" open>
  <summary></summary>
  <div class="marginalia-body">
    exec 报 no such file or directory 而文件确实存在时，十有八九是动态加载器或者脚本首行 shebang 指向的解释器不存在。
  </div>
</details>

## 二、根文件系统：overlayfs 的分层与写时复制

### 2.1 三个目录和一个合并视图

容器镜像由若干只读层组成，每一层是一个目录树。运行容器时，containerd 用 [overlayfs](https://docs.kernel.org/filesystems/overlayfs.html) 把这些只读层作为 `lowerdir`，再加一个空的可写目录作为 `upperdir`，叠成容器看到的根目录。`workdir` 是 overlayfs 内部做原子操作用的临时目录，必须和 `upperdir` 在同一个文件系统上。

在容器里执行 `mount`，可以直接看到这一组参数：

```text
overlay on / type overlay (rw,relatime,
  lowerdir=.../snapshots/1888/fs:.../snapshots/1795/fs:.../snapshots/1786/fs,
  upperdir=.../snapshots/1889/fs,
  workdir=.../snapshots/1889/work)
```

`linux-lab` 镜像有三层（Debian 基础层、apt 安装层等），对应三个 `lowerdir`；当前容器独占一个 `upperdir`。同一台机器上用同一个镜像启动一百个容器，三个只读层只存一份，每个容器只多出自己的可写层，这是容器启动快、占用小的主要原因。

### 2.2 手工挂载一次，观察 copy-up 与 whiteout

下面的实验手工构造一个两文件的下层，再挂载 overlay，在合并视图里分别修改、删除和新建文件：

```bash
mkdir -p /ov && mount -t tmpfs tmpfs /ov && cd /ov
mkdir lower upper work merged
echo "from lower" > lower/a.txt; echo "keep me" > lower/b.txt
mount -t overlay overlay -o lowerdir=/ov/lower,upperdir=/ov/upper,workdir=/ov/work /ov/merged
echo "changed in merged" > merged/a.txt
rm merged/b.txt
echo new > merged/c.txt
```

```text
## lower after writes:
-rw-r--r-- 1 root root 11 a.txt
-rw-r--r-- 1 root root  8 b.txt
from lower
## upper:
-rw-r--r-- 1 root root   18 a.txt
c--------- 2 root root 0, 0 b.txt
-rw-r--r-- 1 root root    4 c.txt
## merged:
-rw-r--r-- 1 root root 18 a.txt
-rw-r--r-- 1 root root  4 c.txt
```

三处变化对应 overlayfs 的三条规则。具体来说，修改 `a.txt` 时，内核先把下层的整份文件复制到上层，再在上层修改，这一步称为 copy-up，下层的 `a.txt` 内容始终是 `from lower`；删除 `b.txt` 时，下层的文件无法删除，内核在上层放一个设备号为 `0, 0` 的字符设备，称为 whiteout，合并视图看到 whiteout 就把下层同名文件当作不存在；新建的 `c.txt` 只出现在上层。镜像层因此可以被任意多个容器共享而不被修改。

### 2.3 copy-up 的代价：改一个字节，先复制整份文件

copy-up 是按整个文件进行的，这在大多数情况下没有问题，但在可写层空间受限时会产生反直觉的失败。下面的实验把上层放在一个 4 MiB 的 tmpfs 上，下层放一个 8 MiB 的文件，然后只往这个文件末尾追加一个字节：

```text
$ df -h /m /up
overlay         4.0M     0  4.0M   0% /m
tmpfs           4.0M     0  4.0M   0% /up
$ echo x >> /m/big.bin
bash: line 7: /m/big.bin: No space left on device
```

`df` 显示还有 4 MiB 可用，追加 1 个字节却报磁盘已满。原因在于写入之前必须先把 8 MiB 的整个文件 copy-up 到上层，而上层只有 4 MiB。在 Agent 场景里，这类问题通常出现在修改镜像里预装的大文件时，例如一个很大的 SQLite 数据库、一个预先下载的模型文件，或者被 `sed -i` 改写的大型日志。云端沙箱的磁盘配额一般是针对可写层计算的，镜像层再大也不占配额，但被修改过的部分会整份算进去。

## 三、cgroup v2：给一组进程记账和设限

### 3.1 统一层级与接口文件

[cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) 只有一棵层级树，挂载在 `/sys/fs/cgroup`。树上的每个目录就是一个组，目录里的文件就是接口：往 `cgroup.procs` 写一个 PID，就把这个进程移入该组；往 `memory.max` 写一个值，就为整组设置内存上限。控制器（memory、pids、cpu、io 等）需要由父组在 `cgroup.subtree_control` 里显式下放给子组。

v2 有一条容易踩到的规则：除根组以外，一个组不能既直接包含进程、又向子组下放控制器，这条规则称为 no internal process constraint。我在实验里第一次往 `cgroup.subtree_control` 写 `+memory` 时就收到了 `Device or resource busy`，原因是容器的 init 进程还在这个组里。正确的做法是先建一个叶子组，把当前 shell 移进去，再下放控制器：

```bash
cd /sys/fs/cgroup
mkdir init && echo $$ > init/cgroup.procs        # 先把自己挪进叶子组
echo "+memory +pids +cpu" > cgroup.subtree_control
mkdir lab                                        # 实验用的子组
```

这也是 systemd 和容器运行时总是把进程放在叶子节点上的原因。下表列出本文会用到的接口文件：

| 文件 | 作用 | 超限后果 |
|------|------|----------|
| `memory.max` | 内存硬上限 | 先尝试回收，回收不动则在组内触发 OOM killer |
| `memory.high` | 内存软上限 | 超过后组内进程被限速并强制回收，不会被杀 |
| `memory.events` | 计数：`high`、`max`、`oom`、`oom_kill` | 只读，排障的第一证据 |
| `memory.peak` | 历史最高用量 | 只读 |
| `pids.max` | 组内任务数上限（含线程） | `fork`/`clone` 返回 `EAGAIN` |
| `cpu.max` | `配额 周期`，单位微秒 | 用完配额后整组被节流到下一个周期 |
| `io.max` | 按设备限制读写字节数和 IOPS | 超过后 IO 被延后 |
| `cgroup.kill` | 写 1 杀死整组 | 向组内所有进程发 SIGKILL |

### 3.2 memory.max：被内核杀掉的那一刻

先在 `lab` 组里设置 100 MiB 的硬上限，并把交换分区的额度设为 0，然后启动一个每次申请 1 MiB、一共申请 400 MiB 的 Python 进程：

```bash
echo 100M > lab/memory.max; echo 0 > lab/memory.swap.max
bash -c "echo \$\$ > /sys/fs/cgroup/lab/cgroup.procs; exec python3 -c '
b=[]
for i in range(400):
    b.append(bytearray(1024*1024))
    if i%50==0: print(i, flush=True)'"
echo "exit=$?"
cat lab/memory.events lab/memory.peak
```

```text
0
50
bash: line 15:    11 Killed     bash -c "echo \$\$ > ...
exit=137
low 0
high 0
max 35
oom 1
oom_kill 1
oom_group_kill 0
104857600
```

进程在打印 50 之后、打印 100 之前被杀，shell 只留下一个 `Killed`，退出码 137。`memory.events` 记录了整个过程：`max 35` 表示用量有 35 次撞到了上限、触发了回收；回收不动之后发生 1 次 OOM，杀掉 1 个进程。`memory.peak` 恰好是 104857600 字节，也就是 100 MiB。内核日志里有更完整的记录：

```text
python3 invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0
oom-kill:constraint=CONSTRAINT_MEMCG, ... oom_memcg=/.../lab, task_memcg=/.../lab, task=python3, pid=8230
Memory cgroup out of memory: Killed process 8230 (python3) total-vm:112896kB, anon-rss:102400kB, file-rss:4364kB ...
```

`constraint=CONSTRAINT_MEMCG` 说明这次 OOM 是 cgroup 内部的，宿主机整体并不缺内存；`oom_memcg` 给出了出事的组。在云端沙箱里，Agent 通常读不到宿主的 `dmesg`，但能读到自己所在组的 `memory.events`，这个文件是判断 137 是否来自 OOM 的最直接证据。

### 3.3 Docker 的 --memory 只是在写同一个文件

Docker 的资源参数最终都会落到 cgroup 接口文件上。启动一个带限制的容器，再从容器里读这些文件：

```bash
docker run -d --name statdemo --memory 128m --pids-limit 50 --cpus 0.5 linux-lab sleep 60
docker exec statdemo sh -c 'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max /sys/fs/cgroup/pids.max'
```

```text
134217728
50000 100000
50
```

`--memory 128m` 变成 `memory.max` 的 134217728 字节，`--cpus 0.5` 变成每 100 毫秒周期内 50 毫秒的 CPU 配额，`--pids-limit 50` 变成 `pids.max`。同样地，`--memory 64m` 的容器申请 200 MiB 时会以 137 退出，`docker inspect` 会显示 `OOMKilled=true ExitCode=137`。Docker 判断 `OOMKilled` 的依据正是 cgroup 的 OOM 事件，而不是退出码。

### 3.4 memory.high：限速而不是杀死

`memory.high` 的语义和 `memory.max` 不同。超过 `memory.high` 之后，内核会让组内进程在分配内存时同步执行回收，并对它们限速，但不会触发 OOM killer。下面在 `mh` 组里设置 50 MiB 的软上限，再让进程写满 80 MiB：

```text
ok 0.02s
exit=0
high 207
max 0
oom_kill 0
52690944        # memory.peak
```

进程正常结束，`high` 事件发生了 207 次，峰值被压在 50 MiB 左右。这台 OrbStack 虚拟机配有 zram 交换分区，并且这次实验没有把 `memory.swap.max` 设为 0，所以可以推断超出部分被换出到了 zram，进程本身几乎没有感觉到减速。如果没有可用的交换空间，匿名内存无法回收，进程会在 `memory.high` 附近被反复节流，表现为越来越慢而不是被杀。

这两个接口的分工可以概括为：`memory.high` 是给进程施压的阀门，`memory.max` 是最后的断路器。对 Agent 沙箱来说，只设 `memory.max` 的效果是任务在毫无征兆的情况下被杀；同时设置一个略低的 `memory.high`，可以让任务先变慢，给监控和 Agent 留出发现问题的时间。

### 3.5 OOM killer 挑谁：oom_score 与 oom_score_adj

组内有多个进程时，OOM killer 会按 `/proc/<pid>/oom_score` 选择受害者。这个分数主要由进程占用的内存决定，再叠加 `oom_score_adj`（取值 -1000 到 1000，-1000 表示永不被选中）。下面的实验在 120 MiB 上限的组里先放两个常驻进程：A 占 40 MiB，`oom_score_adj` 为 0；B 占 30 MiB，`oom_score_adj` 为 1000。再启动一个要申请 80 MiB 的 C：

```text
A(adj 0) score=667  B(adj 1000) score=1334
bash: line 14:    10 Killed    ... echo 1000 > /proc/\$\$/oom_score_adj; exec python3 /tmp/eat.py 30 30
bash: line 14:    14 Killed    ... exec python3 /tmp/eat.py 80 1
C exit=137
9 alive
10 gone
oom_kill 2
```

```text
Killed process 13119 (python3) ... anon-rss:33732kB ... oom_score_adj:1000
Killed process 13129 (python3) ... anon-rss:45128kB ... oom_score_adj:0
```

第一次 OOM 时，B 占的内存比 A 少，却因为 `oom_score_adj` 为 1000 而先被杀；B 释放的 30 MiB 不够 C 继续增长，于是发生第二次 OOM，这时 C 已经长到 45 MiB，超过了 A，成为第二个受害者。A 始终存活。

在 Agent harness 里，这个机制有直接的用途。harness 自己的守护进程、负责回传日志的 sidecar，应当调低 `oom_score_adj`，让内存紧张时优先被杀的是 Agent 启动的测试进程，而不是负责汇报结果的进程。否则会出现一种很难排查的情况：任务本身被杀之前，回传进程先被杀，Agent 连 137 都收不到，只看到连接断开。cgroup v2 还提供了 `memory.oom.group`，设为 1 时一旦组内发生 OOM，整组进程一起被杀，适合不能只死一半的工作负载。

### 3.6 pids.max：fork 失败与 EAGAIN

`pids.max` 限制组内任务的总数，线程也计算在内。下面在 `pids.max` 为 20 的组里让 Python 连续 fork 40 次：

```text
forked 19 then: [Errno 11] Resource temporarily unavailable
pids.current 20
max 1        # pids.events
```

Python 进程本身占 1 个，fork 出 19 个子进程之后，第 20 次 `fork` 返回 `EAGAIN`，错误信息是 `Resource temporarily unavailable`。用 bash 做同样的实验，看到的是 `bash: fork: retry: Resource temporarily unavailable`。这条错误信息具有一定的误导性：它看上去像系统负载过高，实际上是撞到了一个固定的配额。`pids.events` 里的 `max` 计数会记录被拒绝的次数。

在 Agent 场景里，`pids.max` 的主要作用是防止失控的进程繁殖，例如一个递归调用自己的脚本，或者一个并发度没有上限的构建工具。需要注意的是，Java、Go 和 Node 的运行时会创建大量线程，一个 JVM 起步就可能有几十个线程，配额设得过低会让正常的构建失败。

### 3.7 cpu.max：配额与节流

`cpu.max` 的格式是 `配额 周期`。写入 `20000 100000` 表示每 100 毫秒的周期内，整组最多使用 20 毫秒 CPU 时间。实验让一个死循环在这个组里运行 3 秒：

```text
usage_usec 619180
nr_periods 31
nr_throttled 31
throttled_usec 2428540
```

3 秒内一共用了 0.62 秒 CPU，约为 20.6%，与配额一致；31 个周期全部发生了节流，累计被节流 2.43 秒。CPU 配额超限不会杀死进程，只会让它变慢。这意味着在沙箱里，CPU 配额不足的典型表现是测试超时，而不是报错。如果 harness 给命令设置了墙钟超时，CPU 节流和第一篇讲的超时清理就会叠加在一起：命令先因为节流变慢，再因为超时被 SIGTERM，最终的退出码是 143，而真正的原因要到 `cpu.stat` 的 `nr_throttled` 里去找。

### 3.8 cgroup.kill：一次清掉整组

[第一篇](/posts/linux-process-fd-buffering/) 讨论过整树清理的难点：按进程组发信号，漏掉调用过 `setsid` 的子进程；按父子关系遍历，漏掉已经被重新挂到 1 号进程下的孤儿。cgroup 从另一个维度解决了这个问题：子进程在 fork 时自动继承父进程所在的 cgroup，并且无法通过 `setsid` 或成为孤儿而离开。下面的实验在 `kill` 组里同时制造了这两种情况：

```text
    PID    PPID    PGID     SID CMD
     37       1       1       1 bash -c echo $$ > .../kill/cgroup.procs; setsid bash -c "..." & sleep 300 & wait
     39      37      39      39 bash -c sleep 300 & sleep 300 & (sleep 300 &) ; wait
     40      37       1       1 sleep 300
     41      39      39      39 sleep 300
     42      39      39      39 sleep 300
     44       1      39      39 sleep 300
```

39 号进程通过 `setsid` 建立了新的会话，按原进程组发信号已经触达不到它；44 号进程是 `(sleep 300 &)` 产生的孤儿，父进程已经变成 1。然而它们都还在同一个 cgroup 里。向 `cgroup.kill` 写 1 之后：

```text
after kill:
0                # cgroup.procs 行数
populated 0
frozen 0
```

组内 6 个进程全部消失，`cgroup.events` 的 `populated` 变为 0。harness 可以监听这个文件的变化，以确认清理已经完成。`cgroup.kill` 从 Linux 5.14 开始提供；更早的内核可以先向 `cgroup.freeze` 写 1 冻结整组，再逐个发送 SIGKILL，这样可以避免在遍历过程中又有新进程被 fork 出来。

<details class="marginalia interview" open>
  <summary></summary>
  <div class="marginalia-body">
    137 只说明进程死于 SIGKILL，不说明是谁发的。OOM、超时后的 kill -9、cgroup.kill 都会得到 137；要判断是不是 OOM，看 memory.events 的 oom_kill 或 docker inspect 的 OOMKilled。
  </div>
</details>

### 3.9 退出码的约定

上面反复出现的 137 来自 shell 和容器运行时的一个约定：进程被信号杀死时，报告的退出码是 128 加上信号编号。实验结果如下：

| 信号 | 编号 | 退出码 | 常见来源 |
|------|------|--------|----------|
| SIGTERM | 15 | 143 | 超时后的优雅终止、`docker stop` |
| SIGKILL | 9 | 137 | OOM killer、`kill -9`、`cgroup.kill`、`docker stop` 超过宽限期 |
| SIGSEGV | 11 | 139 | 程序访问非法内存 |
| SIGINT | 2 | 130 | Ctrl-C |

需要注意的是，这只是一个约定。在 `waitpid` 层面，信号致死和正常退出是两种不同的状态，程序自己调用 `exit(137)` 也会得到 137。Agent 在拿到 137 时，应当把它理解为一个需要进一步取证的线索，而不是结论。

## 四、共享内核：容器的隔离边界

在 OrbStack 上分别启动两个不同镜像的容器，执行 `uname -r`：

```text
$ docker run --rm linux-lab uname -r
7.2.12-orbstack-00394-gbecdd6130068
$ docker run --rm debian:bookworm uname -r
7.2.12-orbstack-00394-gbecdd6130068
$ uname -r          # Mac 宿主
25.5.0
```

两个容器的内核版本完全相同，因为它们共享 OrbStack 那台 Linux 虚拟机的内核；Mac 自己的内核是 Darwin 25.5.0，和容器毫无关系。这个实验同时说明了两件事：在 Mac 上运行容器，本身就需要一台 Linux 虚拟机；而同一台虚拟机里的所有容器，共用一个内核。

共享内核决定了容器的隔离边界。具体来说，容器进程可以调用宿主内核暴露的几百个系统调用，seccomp 默认配置会拦截其中一部分危险调用，但剩下的部分仍然直接进入宿主内核执行。一旦内核里某个系统调用的实现存在可利用的漏洞，容器内的代码就有可能借此获得宿主权限。与此同时，配置失误会让隔离直接失效：`--privileged` 恢复了全部 capabilities 并关闭了 seccomp，挂载 `/var/run/docker.sock` 等于把创建任意容器的权限交给了容器内的进程，把宿主目录可写地挂进来则让容器可以修改宿主上的文件。本文的实验大量使用了 `--privileged`，这是为了在容器里继续创建 cgroup 和 namespace，在生产环境里不应当这样做。

从 Agent 的角度看，问题在于 Agent 执行的代码本质上是不可信的。它可能来自模型的幻觉，也可能来自仓库里被投毒的依赖，或者网页内容中的提示词注入。我的判断是：在单租户的开发机上，上一篇讲的 bwrap 沙箱或者一个配置得当的容器已经足够；而在多租户的云端，同一台物理机上运行着互不相识的用户的 Agent，内核这一层的共享就成了不可接受的风险。由此引出了两条更强的隔离路线。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-container-boxes.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">一个内核</span>
  </div>
  <p class="duang-whisper-body">每个箱子都觉得自己是整台机器，可地板只有一块。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

## 五、强隔离的两条路：gVisor 与微虚拟机

两条路线的出发点相同：既然风险来自容器进程直接调用宿主内核，那就在两者之间再插入一层。区别在于这一层是什么。

### 5.1 gVisor：在用户态重新实现一个内核

[gVisor](https://github.com/google/gvisor) 的做法是在用户态实现一个应用内核，称为 Sentry，用 Go 编写。容器里的程序发出系统调用时，由平台层截获并交给 Sentry 处理。按照 [gVisor 的平台文档](https://github.com/google/gvisor/blob/master/g3doc/architecture_guide/platforms.md)，截获方式目前有两种：默认的 systrap 平台利用 seccomp 的 `SECCOMP_RET_TRAP`，让系统调用触发一个信号再转交给 Sentry；KVM 平台则让 Sentry 同时扮演客户机内核和虚拟机监视器，在裸金属上性能更好。早期的 ptrace 平台已经在 2023 年中被 systrap 取代。文件访问交给独立的 Gofer 进程代理。

[gVisor 的安全模型](https://github.com/google/gvisor/blob/master/g3doc/architecture_guide/security.md) 写得很直接，第一条原则是：没有任何系统调用会被直接透传给宿主，每个支持的调用在 Sentry 里都有一份独立实现。Sentry 自己对宿主的调用也被限制在一个明确列举的小集合里，不允许打开新文件、创建新 socket；Sentry 必须是纯 Go 二进制，不允许使用 CGo。这一设计的代价同样明确：所有内核功能都需要在 Sentry 里重新实现一遍，因此冷门的 ioctl、特殊文件系统功能和 raw socket 等接口不被支持，系统调用密集的负载会明显变慢。gVisor 以 OCI 运行时 `runsc` 的形式提供，可以直接替换 runc 接入 Docker 和 containerd。

### 5.2 微虚拟机：让每个任务有自己的内核

另一条路线是虚拟化。传统虚拟机的问题在于重：QEMU 要模拟 BIOS、PCI 总线、USB 控制器、显卡等大量设备，启动需要数秒，每台虚拟机的额外内存开销也很可观。微虚拟机保留了虚拟化的隔离边界，同时把设备模型削减到运行一个工作负载所需的最小集合。

[Firecracker](https://github.com/firecracker-microvm/firecracker) 是这一路线的代表，由 AWS 开源，用 Rust 编写，服务于 AWS Lambda 和 Fargate。它基于 Linux 的 KVM：KVM 通过 `/dev/kvm` 把 CPU 的硬件虚拟化能力暴露给用户态，客户机代码直接在 CPU 上运行，Firecracker 只负责管理和设备模拟。按照它的 [设计文档](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)，Firecracker 只向客户机提供 virtio-net 和 virtio-block 两类模拟设备，外加一个串口和一个只用于重启的部分键盘控制器，另有 vsock 等可选设备。网络设备由宿主上的 TAP 设备支撑，块设备由宿主上的文件支撑。每个 Firecracker 进程只运行一台微虚拟机，进程内有 API、VMM 和 vCPU 三类线程。

virtio 在这里的作用值得单独说明。virtio 是一套半虚拟化设备标准，客户机内核知道自己运行在虚拟机里，通过共享内存中的环形队列和 VMM 交换数据，而不需要 VMM 去逐条模拟真实网卡的寄存器行为。设备模型越小，VMM 中能被客户机触达的代码就越少，这是微虚拟机只保留 virtio 设备的主要理由。

Firecracker 在 [SPECIFICATION.md](https://github.com/firecracker-microvm/firecracker/blob/main/SPECIFICATION.md) 里给出了一组由集成测试保证的数字。测试环境是 M5D.metal 和 M6G.metal 实例；VMM 进程启动到 API socket 可用，消耗约 8 毫秒 CPU 时间，墙钟时间典型值约 12 毫秒；对于 1 个 vCPU、128 MiB 内存的微虚拟机，VMM 线程的内存开销不超过 5 MiB；从收到 `InstanceStart` 到客户机执行 `/sbin/init`，不超过 125 毫秒，这一项使用的是关闭串口、精简过的内核和根文件系统。作为对照，我在 OrbStack 上测了 5 次 `docker run --rm linux-lab true` 的墙钟时间，第一次 0.46 秒，之后稳定在 0.20 到 0.24 秒。两者的测量口径、硬件和工作内容都不同，这组数字不能直接比较，只能说明一点：微虚拟机的启动开销已经和容器处在同一个数量级。

在生产环境中，Firecracker 应当通过 [jailer](https://github.com/firecracker-microvm/firecracker/blob/main/docs/jailer.md) 启动。jailer 负责完成需要特权的准备工作：创建 cgroup、进入指定的 network namespace、chroot 到独立目录、设置资源限制，然后降权为普通用户再执行 Firecracker。Firecracker 自身还会为每个线程加载独立的 seccomp 过滤器。设计文档里的一句话概括了它的安全假设：vCPU 线程一旦启动，就被视为在运行恶意代码。换句话说，微虚拟机的防线有两层：第一层是硬件虚拟化，第二层是 VMM 进程本身被 namespace、cgroup、seccomp 和降权关在一个容器式的牢笼里。

[Kata Containers](https://github.com/kata-containers/kata-containers) 走的是同一条路线，但目标是兼容容器生态：它实现了 OCI 运行时接口，每个 Pod 或容器运行在一台轻量虚拟机里，可以选择 QEMU、Cloud Hypervisor、Firecracker 或它内置的 Dragonball 作为虚拟机监视器，对上层的 Kubernetes 来说，它和 runc 没有区别。

### 5.3 三种隔离方式的对照

<section class="article-embed-note">
  <p class="article-embed-note-title">容器、gVisor 与微虚拟机</p>
  <table class="article-compare-table">
    <thead>
      <tr>
        <th>对比点</th>
        <th>容器（runc）</th>
        <th>gVisor（runsc）</th>
        <th>微虚拟机（Firecracker）</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>系统调用落在哪里</td>
        <td>直接进入宿主内核</td>
        <td>被 Sentry 截获，在用户态实现</td>
        <td>进入客户机自己的内核</td>
      </tr>
      <tr>
        <td>隔离边界</td>
        <td>namespace + cgroup + seccomp</td>
        <td>Sentry 加上宿主 seccomp</td>
        <td>硬件虚拟化加上 jailer</td>
      </tr>
      <tr>
        <td>对宿主的要求</td>
        <td>普通 Linux 内核</td>
        <td>普通 Linux，KVM 可选</td>
        <td>必须有 /dev/kvm</td>
      </tr>
      <tr>
        <td>兼容性代价</td>
        <td>几乎没有</td>
        <td>部分系统调用和 ioctl 不支持</td>
        <td>需要准备客户机内核和根文件系统</td>
      </tr>
      <tr>
        <td>主要开销</td>
        <td>最小</td>
        <td>系统调用密集时明显</td>
        <td>每台约数 MiB VMM 内存，加上客户机内核</td>
      </tr>
    </tbody>
  </table>
  <p class="article-embed-note-foot">三者的差别归结为一个问题：不可信代码的系统调用，最终由哪一个内核来执行。</p>
</section>

我们可以从这张表里得到一个判断：容器的隔离依赖于宿主内核没有漏洞，gVisor 的隔离依赖于 Sentry 没有漏洞且宿主暴露面足够小，微虚拟机的隔离依赖于 KVM 和一个很小的设备模型没有漏洞。三者的攻击面依次缩小，兼容性和运维复杂度依次上升。多租户的 Agent 云平台大多选择后两者，原因也在于此。

## 六、快照与冷启动

微虚拟机的启动已经很快，但 Agent 沙箱真正的冷启动成本往往不在启动本身，而在启动之后：克隆仓库、安装依赖、编译、拉取 Docker 镜像，这些步骤动辄需要几分钟。快照的意义在于把这部分成本付一次，之后的每个任务都从准备好的状态开始。

快照分为两种，它们保存的内容和适用的场景不同。

文件系统快照只保存磁盘内容。Anthropic 的 [Claude Code 云环境文档](https://code.claude.com/docs/en/cloud-environments.md) 描述的就是这种：环境的 setup 脚本在第一次会话时运行，如果在大约五分钟内完成，系统会对文件系统做快照，之后的会话直接从这个快照开始，跳过 setup 脚本；文档同时说明，快照只保存写到磁盘上的内容，setup 脚本启动的数据库、`docker compose up` 起来的服务等运行中的进程不会被保留，缓存大约两天后过期并重建。OpenAI 的 [Codex Cloud（Legacy）环境文档](https://developers.openai.com/codex/cloud/environments) 的描述是，Codex 会缓存容器状态最多 12 小时，恢复缓存的容器时可以额外运行一个 maintenance 脚本，用于更新依赖。

内存快照则连同运行状态一起保存。Firecracker 的 [快照文档](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md) 说明，一个快照由客户机内存文件和微虚拟机状态文件组成；恢复时不会把整个内存文件读进来，而是用 `MAP_PRIVATE` 映射内存文件，在运行时按需加载内存页。这意味着恢复一台已经启动好内核、预热好进程的微虚拟机，开销远小于重新启动。E2B 的开源运行时 [e2b-dev/infra](https://github.com/e2b-dev/infra) 在 README 中写明，它为每个沙箱分配一台 Firecracker 微虚拟机，从快照恢复，Agent 停止时暂停。

内存快照有一个必须正视的安全问题。Firecracker 文档专门用一节讨论快照的唯一性：如果同一个快照被恢复多次，客户机里本应唯一的东西就不再唯一，包括标识符、随机数和随机数种子、内核熵池以及加密令牌。文档的结论是，在缺少可靠机制保证这些值在恢复后重新生成的情况下，从同一个状态多次恢复执行是不安全的。对于 Agent 沙箱，这条约束意味着：预热池可以从同一个基础快照克隆出很多台微虚拟机，但快照应当在生成任何密钥、令牌和会话标识之前制作，凭据必须在恢复之后再注入。

## 七、云端 Agent 沙箱的架构

把前面几节的机制组合起来，就得到了云端 Agent 沙箱的大致形态。下面先列出能够从官方文档核实的事实，再给出我的归纳。

Claude Code 的云端会话，按照 [官方文档](https://code.claude.com/docs/en/claude-code-on-the-web.md)，默认运行在 Anthropic 管理的隔离虚拟机中；每个会话获得一台新的虚拟机，运行 Ubuntu 24.04 x86_64，资源上限约为 4 个 vCPU、16 GB 内存和 30 GB 磁盘。网络访问分为三档：None 没有出站网络，Limited 只允许包管理器、GitHub、云 SDK 等默认白名单加上用户列出的域名，Full 允许任意域名。所有出站流量经过一个 HTTP/HTTPS 安全代理。GitHub 操作走一个独立的代理：虚拟机里的 git 客户端只持有一个范围受限的凭据，代理验证后再替换为用户真实的 GitHub token，真实凭据从不进入虚拟机；代理还会拒绝删除分支和推送标签。用户添加的 API 密钥同样存放在虚拟机之外，由代理在请求离开虚拟机之后附加到匹配的请求上。文档也明确指出了一个边界：即使网络访问设为 None，Claude Code 仍然可以与 Anthropic API 通信，数据因此仍有可能离开虚拟机。

Codex Cloud（Legacy）的 [文档](https://developers.openai.com/codex/cloud/environments) 描述了另一种分阶段的做法：每个任务创建一个容器，检出指定分支，运行 setup 脚本，此时可以联网安装依赖；进入 Agent 阶段之后，互联网访问默认关闭，可以按环境配置为受限或不受限。secrets 只在 setup 脚本阶段可用，进入 Agent 阶段之前会被移除。

E2B 的 [开源运行时](https://github.com/e2b-dev/infra) 给出了更底层的视角：控制面 API 只决定沙箱在哪个节点运行，每个节点上的 orchestrator 负责 Firecracker 进程、network namespace、块设备和 cgroup；每个沙箱是一台独立的 Firecracker 微虚拟机，有自己的 cgroup 和 network namespace，出站流量经过每个沙箱独立的 nftables 防火墙，并按 SNI 和 Host 头执行域名白名单和黑名单。

```mermaid
flowchart TB
  U["用户提交任务"] --> CP["控制面<br/>调度、记录状态"]
  CP --> POOL["预热池<br/>从快照恢复的空闲沙箱"]
  POOL --> SB
  subgraph SB["单个任务的沙箱：容器或微虚拟机"]
    A["Agent harness"] --> CMD["Agent 执行的命令<br/>npm test · pip install · git"]
    CMD --> FS["仓库克隆 + 依赖缓存<br/>来自文件系统快照"]
  end
  CMD -->|所有出站流量| EG["出口代理<br/>域名白名单 · 限速"]
  CMD -->|git 操作| GP["凭据代理<br/>受限凭据换真实 token"]
  EG --> NET["包仓库 · 白名单域名"]
  GP --> GH["GitHub"]
  V[("真实凭据")] -.只在代理侧.-> GP
```

我的归纳是，这几家的实现细节各不相同，但都遵循了同一组设计原则。其一，一个任务一个隔离环境，任务结束即回收，不在任务之间共享可写状态。其二，把耗时的准备工作前移到快照里，用预热池掩盖启动延迟。其三，网络出口只有一个，所有流量经过代理，在代理上实施白名单。其四，真实凭据不进入沙箱，沙箱里只有一个范围受限的替身，由沙箱外的代理负责替换。第三和第四条之所以重要，是因为它们直接回应了提示词注入的风险：即使 Agent 被网页内容诱导去读取环境变量并外发，沙箱里也没有值得外发的东西，外发的通道也受到控制。凭据不在沙箱里，比任何检测外发的规则都更可靠。

## 八、一条完整的轨迹：一次 npm test 被杀

下面把开篇第一种失败按时间顺序走一遍，标出每一步发生在哪一层。

<section class="article-embed-note">
  <p class="article-embed-note-title">从提交任务到 Killed</p>
  <div class="article-diagram-head">
    <span>Agent 与 harness</span>
    <span>内核与沙箱</span>
  </div>
  <div class="article-flow-stack">
    <div class="article-flow-row is-server">
      <p><b>t0 分配沙箱</b></p>
      <p>控制面从预热池取出一台从快照恢复的沙箱，cgroup 已设好 memory.max</p>
    </div>
    <div class="article-flow-row is-client">
      <p><b>t1 执行命令</b></p>
      <p>harness 在沙箱里启动 npm test，子进程自动落在同一个 cgroup</p>
    </div>
    <div class="article-flow-row is-server">
      <p><b>t2 内存上涨</b></p>
      <p>测试框架并行起了多个 worker，memory.events 的 max 计数开始增长，内核反复回收</p>
    </div>
    <div class="article-flow-row is-server">
      <p><b>t3 回收失败</b></p>
      <p>匿名内存无处可换，组内触发 OOM，按 oom_score 选中占用最大的 worker 发 SIGKILL</p>
    </div>
    <div class="article-flow-row is-client">
      <p><b>t4 收到结果</b></p>
      <p>npm 看到子进程被信号杀死，自己以非零码退出，日志最后一行是 Killed，退出码 137</p>
    </div>
    <div class="article-flow-row is-client">
      <p><b>t5 Agent 判断</b></p>
      <p>只看输出会误判为测试不稳定；读 memory.events 看到 oom_kill 增加，才定位到内存</p>
    </div>
    <div class="article-flow-row is-client">
      <p><b>t6 处置</b></p>
      <p>降低测试并发度，或者请求更大规格的沙箱，而不是原样重跑</p>
    </div>
  </div>
  <p class="article-embed-note-foot">Agent 只读得到 t4 的输出，原因却记录在 t2 和 t3 的接口文件里。</p>
</section>

这条轨迹说明，harness 在把命令结果交给 Agent 时，只交回 stdout、stderr 和退出码是不够的。更好的做法是在命令以 137 结束时，同时附上所在 cgroup 的 `memory.events` 变化量；在命令以 143 结束时，附上 `cpu.stat` 的节流计数和超时设置。这些信息对 harness 来说是几次文件读取，对 Agent 来说是正确判断的前提。

## 九、排障方法：先分层，再取证

### 9.1 五个层次

我把沙箱里的问题分为五个层次，每一层都有自己的现象、第一条命令和接口文件。排障时先根据现象判断层次，再去那一层读证据，而不是在命令输出上反复试错。

| 层次 | 典型现象 | 先执行 | 再看 |
|------|----------|--------|------|
| 进程 | 卡住、残留、退出码异常 | `ps -o pid,ppid,pgid,sid,stat,cmd -e` | `/proc/<pid>/status`、`/proc/<pid>/stack` |
| 文件 | `no such file`、`permission denied`、`ENOSPC` | `strace -f -e trace=openat,execve` | `mount`、`df -h`、ELF interpreter |
| 网络 | 解析失败、连接超时、端口冲突 | `ss -tlnp`、`getent hosts` | `/etc/resolv.conf`、代理环境变量、`/proc/<pid>/ns/net` |
| 资源 | 137、变慢、`fork` 失败 | `cat /sys/fs/cgroup/memory.events` | `pids.events`、`cpu.stat`、`dmesg` |
| 隔离 | 宿主能看到、沙箱里看不到，或者反过来 | `readlink /proc/<pid>/ns/*` | `nsenter -t <pid> -n/-m` |

### 9.2 /proc：一个进程的全部档案

`/proc/<pid>/` 是排障时信息最集中的地方。下面是对一个 `python3 -m http.server` 进程的读取结果：

```text
$ grep -E "^(Name|State|PPid|Threads|VmRSS|NSpid)" /proc/$PID/status
Name:	python3
State:	S (sleeping)
PPid:	6
NSpid:	8
VmRSS:	   18592 kB
Threads:	1
$ cat /proc/$PID/cgroup
0::/
$ ls -l /proc/$PID/fd
lr-x------ 0 -> /dev/null
l-wx------ 1 -> /dev/null
l-wx------ 2 -> /dev/null
lrwx------ 3 -> socket:[37401]
$ grep -E "Max open files|Max processes" /proc/$PID/limits
Max processes             64281                64281                processes
Max open files            20480                1048576              files
```

`status` 给出进程状态和内存，`NSpid` 一行在嵌套 PID namespace 时会列出进程在每一层的编号；`cgroup` 给出进程所在的组，`0::/` 表示它在当前 cgroup namespace 的根上；`fd` 列出所有打开的文件描述符，3 号是一个 socket，正是它监听的端口；`limits` 给出 rlimit，`Max open files` 的软限制是 20480。此外，`/proc/<pid>/environ` 以 NUL 分隔保存了进程启动时的环境变量，可以用 `tr '\0' '\n' < /proc/<pid>/environ` 查看，排查代理变量和 PATH 时很有用；`/proc/<pid>/ns/` 下的符号链接给出它所属的各个 namespace。

### 9.3 strace：让失败的系统调用自己说话

[strace](https://man7.org/linux/man-pages/man1/strace.1.html) 基于 ptrace，打印目标进程发出的每一个系统调用、参数和返回值。报错信息含糊时，失败的系统调用和它的 errno 通常就是答案。下面复现开篇第二种失败，在一个新的 network namespace 里执行 curl：

```text
$ unshare --net curl -sS -m 3 https://example.com -o /dev/null
curl: (6) Could not resolve host: example.com
```

curl 只说无法解析主机名，没有说为什么。加上 strace：

```bash
unshare --net strace -f -e trace=openat,connect -o /tmp/tr \
  curl -sS -m 3 https://example.com -o /dev/null
```

```text
12  connect(3, {sa_family=AF_UNIX, sun_path="/var/run/nscd/socket"}, 110) = -1 ENOENT
12  openat(AT_FDCWD, "/etc/nsswitch.conf", O_RDONLY|O_CLOEXEC) = 3
13  openat(AT_FDCWD, "/etc/resolv.conf", O_RDONLY|O_CLOEXEC) = 7
10  connect(7, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("0.250.250.200")}, 16)
      = -1 ENETUNREACH (Network is unreachable)
```

这几行把 glibc 的解析过程完整地展示了出来：先尝试连接 nscd 缓存服务，不存在；读取 `nsswitch.conf` 决定解析顺序；读取 `resolv.conf` 得到 DNS 服务器地址 `0.250.250.200`（这是 OrbStack 写入容器的 DNS 服务器地址）；向它的 53 端口发起连接，得到 `ENETUNREACH`。问题因此被定位为网络不可达，而不是域名不存在、也不是 DNS 服务器拒绝服务。新的 network namespace 里只有一个没有启用的 `lo`，没有任何路由。`-f` 参数在这里是必须的，因为 curl 会在单独的线程里做 DNS 解析，输出里的 10、12、13 就是不同的线程号。

在云端沙箱里，同样的现象往往对应另一种原因：沙箱只允许通过 HTTP 代理出站，直连 DNS 被禁止，而某个工具没有读取 `HTTPS_PROXY` 环境变量，自己去解析域名。此时 strace 看到的会是向 53 端口的连接被拒绝或超时，处理方式是让工具使用代理，而不是修改 DNS 配置。需要注意的是，strace 依赖 ptrace，默认的 seccomp 配置和 capabilities 可能会拦下它，在受限的容器里使用前要确认权限。

### 9.4 nsenter：用宿主的工具看容器里面

开篇第三种失败，端口被占用却看不到进程，通常是因为执行检查的进程和监听端口的进程不在同一个 network namespace 里。下面在一个新的 network namespace 里启动 HTTP 服务，再分别从外面和里面观察：

```text
server pid=8
## ss in current ns:
(nothing on 8000)
## ns links:
net:[4026532621]
net:[4026532722]
## nsenter into its net ns:
State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      5          127.0.0.1:8000      0.0.0.0:*    users:(("python3",pid=8,fd=3))
inside: 200
outside curl exit=7
```

从当前 namespace 执行 `ss -tlnp`，8000 端口上什么都没有；两个 `net:[...]` 编号不同，说明二者不在同一个网络栈里。[nsenter](https://man7.org/linux/man-pages/man1/nsenter.1.html) 用 `setns` 把当前进程加入目标进程的 network namespace，再执行 `ss`，就看到了 python3 在 8000 端口上监听，`fd=3` 和上一节 `/proc/<pid>/fd` 里的 socket 对得上；在里面访问返回 200，在外面访问则连接失败。nsenter 的价值在于，容器镜像里通常没有 `ss`、`ip`、`strace` 这些工具，而 nsenter 只进入指定的 namespace，执行的仍然是宿主上的二进制。`-m` 进入 mount namespace 可以看容器里的文件，`-p` 进入 PID namespace 可以看容器里的进程编号。

<aside class="duang-whisper" aria-label="Duang">
  <div class="duang-whisper-jar-row">
    <img
      class="duang-whisper-jar"
      src="/images/childlike-sketch-container-boxes.png"
      alt=""
      width="88"
      height="88"
      loading="lazy"
      decoding="async"
    />
    <span class="duang-whisper-jar-note">换个箱子看</span>
  </div>
  <p class="duang-whisper-body">看不到不等于不存在，先问一句你站在哪个 namespace 里。</p>
  <p class="duang-whisper-sign">Duang</p>
</aside>

### 9.5 五类典型故障复盘

<strong>故障一：137，没有堆栈。</strong> 现象是命令以 137 退出，输出最后是 `Killed`。证据在 `memory.events`：`oom_kill` 计数增加说明是 OOM；没有增加，则要去找是谁发了 SIGKILL，常见的是 harness 的超时处理或宿主上的清理脚本。在 Docker 环境里，`docker inspect` 的 `OOMKilled` 字段给出同样的判断。处理方式是降低并发度、给测试设置 `--max-old-space-size` 之类的堆上限，或者申请更大的内存配额。

<strong>故障二：fork 失败。</strong> 现象是 `fork: Resource temporarily unavailable` 或者 `EAGAIN`，系统负载却不高。证据在 `pids.current`、`pids.max` 和 `pids.events`。线程计入配额这一点经常被忽略，`ps -eLf | wc -l` 可以统计包括线程在内的任务数。处理方式是找出繁殖进程的源头，或者在确认工作负载合理之后调高配额。

<strong>故障三：DNS 解析失败。</strong> 现象是 `Could not resolve host`。证据靠 strace 获取：看 `resolv.conf` 里的服务器地址，看向 53 端口的连接返回什么。`ENETUNREACH` 说明 namespace 里没有路由，连接被拒绝或超时说明出口策略不允许直连 DNS，此时应当检查工具是否使用了 `HTTPS_PROXY`。

<strong>故障四：端口被占用，却找不到进程。</strong> 现象是 `EADDRINUSE`，`ss` 却看不到监听者。证据是比较 `/proc/<pid>/ns/net`，再用 `nsenter -t <pid> -n ss -tlnp` 进入目标 namespace 查看。另一种可能是上一次任务的 dev server 没有被清理干净，仍然在同一个 namespace 里运行，但属于另一个用户，非 root 的 `ss -p` 看不到其他用户的进程信息。处理方式是用第三节的 `cgroup.kill` 或 PID namespace 的整体销毁来保证清理。

<strong>故障五：磁盘已满，df 却显示有空间。</strong> 现象是 `No space left on device`。证据要分别查看可写层和下层：overlay 的 `df` 报告的是上层文件系统的空间，修改下层的大文件会触发整份 copy-up。还有一种相似的情况是 inode 耗尽，`df -i` 可以看到。处理方式是避免原地修改镜像里的大文件，把大文件放到单独挂载的卷上。

## 十、Agent 场景里的常见错误理解

<strong>错误理解一：容器就是轻量的虚拟机。</strong> 容器没有自己的内核，第四节的 `uname -r` 实验已经说明了这一点。容器和虚拟机的差别不在大小，而在于不可信代码的系统调用由谁执行。在多租户的场景里，这一差别决定了安全边界。

<strong>错误理解二：137 就是内存不够。</strong> 137 只说明进程死于 SIGKILL。OOM、超时后的 `kill -9`、`cgroup.kill`、`docker stop` 超过宽限期，都会得到 137。Agent 应当读取 `memory.events` 或 `OOMKilled` 再下结论。

<strong>错误理解三：杀掉主进程就清理干净了。</strong> 第一篇已经说明，进程组和父子关系都有漏网之鱼。可靠的清理边界是 cgroup 或 PID namespace：前者用 `cgroup.kill`，后者在 1 号进程退出时由内核杀掉整个 namespace 里的进程。

<strong>错误理解四：限制了 CPU，任务就会报错。</strong> CPU 配额超限只会节流，不会报错，表现为变慢和超时。看到超时，应当同时检查 `cpu.stat` 的 `nr_throttled`。

<strong>错误理解五：断网就安全了。</strong> Claude Code 的文档明确写到，网络访问设为 None 时，Claude Code 仍然可以和 Anthropic API 通信，数据仍有可能离开虚拟机。断网缩小了外发的通道，但只要 Agent 自己还在和模型通信，通道就不会是零。更可靠的做法是让沙箱里本来就没有值得外发的凭据。

<strong>错误理解六：快照可以无限复用。</strong> 文件系统快照可以放心复用；带内存的快照被多次恢复时，随机数种子、熵池和令牌都会重复。快照应当在生成任何秘密之前制作，凭据在恢复之后注入。

## 十一、动手复现清单

本文的实验可以按下面的顺序在 OrbStack、Docker Desktop 或任意 Linux 机器上复现。需要创建 cgroup 子组的实验必须在特权容器或宿主上执行。

```bash
# 0. 实验容器（工具镜像可以用 debian:bookworm 再 apt 安装 strace procps iproute2 util-linux python3）
docker run --rm -it --privileged debian:bookworm bash

# 1. 准备 cgroup：先把自己挪进叶子组，再下放控制器
cd /sys/fs/cgroup && mkdir init && echo $$ > init/cgroup.procs
echo "+memory +pids +cpu" > cgroup.subtree_control

# 2. memory.max 与 OOM
mkdir lab && echo 100M > lab/memory.max && echo 0 > lab/memory.swap.max
bash -c 'echo $$ > /sys/fs/cgroup/lab/cgroup.procs; exec python3 -c "b=[bytearray(2**20) for _ in range(400)]"'
echo $?; cat lab/memory.events; dmesg | grep -i "out of memory" | tail -1

# 3. pids.max
mkdir p && echo 20 > p/pids.max
bash -c 'echo $$ > /sys/fs/cgroup/p/cgroup.procs; for i in $(seq 40); do sleep 30 & done'; cat p/pids.events

# 4. cpu.max
mkdir c && echo "20000 100000" > c/cpu.max
bash -c 'echo $$ > /sys/fs/cgroup/c/cgroup.procs; timeout 3 sh -c "while :; do :; done"'; cat c/cpu.stat

# 5. cgroup.kill
echo 1 > p/cgroup.kill; cat p/cgroup.events

# 6. overlayfs 的 copy-up 与 whiteout
mkdir -p /ov && mount -t tmpfs tmpfs /ov && cd /ov && mkdir lower upper work merged
echo a > lower/a.txt; echo b > lower/b.txt
mount -t overlay overlay -o lowerdir=/ov/lower,upperdir=/ov/upper,workdir=/ov/work /ov/merged
echo changed > merged/a.txt; rm merged/b.txt; ls -l upper lower

# 7. 不同 network namespace 里的端口，与 nsenter
unshare --net --fork bash -c "ip link set lo up; exec python3 -m http.server 8000 --bind 127.0.0.1" &
sleep 1; PID=$(pgrep -x python3); ss -tlnp | grep 8000; nsenter -t $PID -n ss -tlnp

# 8. strace 定位 DNS 失败
unshare --net strace -f -e trace=openat,connect curl -sS -m 3 https://example.com -o /dev/null

# 9. 宿主上：Docker 参数与退出码
docker run --rm --memory 64m --memory-swap 64m debian:bookworm \
  python3 -c "b=[bytearray(2**20) for _ in range(200)]"; echo $?
```

## 收尾：Agent 执行层的四层问题

这个系列从一条命令出发，依次往下走了四层。第一层是进程：harness 如何启动命令、接管输入输出、在超时后清理整棵进程树，以及缓冲为什么让输出迟迟不来。第二层是终端：程序为什么在管道和终端下表现不同，持久 shell 与每次快照各自的代价是什么。第三层是本地沙箱：在用户自己的机器上，用 namespace、seccomp 和一个代理通道限制命令能写到哪里、能连到哪里。第四层就是本篇：在云端，用 cgroup 给资源设限，用 gVisor 或微虚拟机把内核也隔开，用快照掩盖冷启动，用代理守住网络出口和凭据。

这四层有一个共同点：模型看到的只是命令的输出，而决定命令命运的状态，散落在进程表、终端设置、namespace 和 cgroup 的接口文件里。我们认为，Agent harness 的工程质量，很大程度上取决于它能否把这些状态收集起来，在 Agent 需要的时候交给它。模型决定了 Agent 想做什么，执行层决定了 Agent 实际能做成什么。

系列入口：[Linux 学习笔记](/posts/linux-column/)。
