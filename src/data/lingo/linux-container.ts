import type { LingoTerm } from "./types";

/** Linux 专栏 · 容器、cgroup 与微虚拟机 domain pack. */
export const LINUX_CONTAINER_LINGO: LingoTerm[] = [
  {
    id: "cgroup-v2",
    title: "cgroup v2",
    subtitle: "控制组第二版",
    definition:
      "Linux 内核用来给一组进程计量和限制资源的机制。v2 只有一棵统一层级，挂在 /sys/fs/cgroup，每个子目录就是一个组；往 cgroup.procs 写 PID 就把进程移进去，往 memory.max、pids.max、cpu.max、io.max 这类接口文件写值就设定上限。\n\nv2 有一条“非根组不能既有进程又向子组下放控制器”的规则，所以通常把进程放在叶子组里。cgroup.kill 可以一次向整组进程发送 SIGKILL。namespace 决定进程看得见什么，cgroup 决定进程用得了多少，两者分工不同。",
    aliases: ["cgroup v2", "cgroups v2", "cgroup", "cgroups", "控制组"],
    source: {
      label: "Linux kernel docs: Control Group v2",
      url: "https://docs.kernel.org/admin-guide/cgroup-v2.html",
    },
  },
  {
    id: "oom-killer",
    title: "OOM killer",
    subtitle: "内存耗尽杀手",
    definition:
      "内存无法回收、分配又必须成功时，内核挑选一个进程发送 SIGKILL 以释放内存的机制。在 cgroup 里触发时，范围只限于超出 memory.max 的那个组，内核日志会写 Memory cgroup out of memory，组内 memory.events 的 oom_kill 计数加一。\n\n挑选依据是 /proc/<pid>/oom_score，它主要由进程的内存占用决定，再叠加 oom_score_adj（-1000 到 1000）。被杀的进程按信号退出，shell 和容器运行时通常把它报告为 137，也就是 128 加 SIGKILL 的编号 9。",
    aliases: ["OOM killer", "OOM Killer", "oom-killer", "oom_score_adj"],
    source: {
      label: "Linux kernel docs: cgroup v2 memory",
      url: "https://docs.kernel.org/admin-guide/cgroup-v2.html#memory",
    },
  },
  {
    id: "overlayfs",
    title: "OverlayFS",
    subtitle: "联合挂载文件系统",
    definition:
      "把一个或多个只读的下层目录（lowerdir）和一个可写的上层目录（upperdir）叠成一个合并视图的内核文件系统，容器镜像的分层就靠它落地。读文件时从上往下找；第一次修改下层文件时，内核先把整份文件复制到上层再改（copy-up）；删除下层文件时，在上层放一个 0/0 设备号的字符设备作为 whiteout，把下层那份遮住。\n\n下层内容始终不变，所以同一个镜像可以被多个容器共享。代价是 copy-up 按整文件进行，改一个大文件的一个字节也要先复制整份。",
    aliases: ["OverlayFS", "overlayfs", "overlay 文件系统", "copy-up", "whiteout"],
    source: {
      label: "Linux kernel docs: Overlay Filesystem",
      url: "https://docs.kernel.org/filesystems/overlayfs.html",
    },
  },
  {
    id: "oci-spec",
    title: "OCI",
    subtitle: "开放容器规范",
    definition:
      "Open Container Initiative 制定的一组容器标准，主要包括镜像规范（镜像由哪些层和配置组成、怎么分发）和运行时规范（一个 bundle 目录加一份 config.json，描述根文件系统、要执行的进程、namespace、cgroup、capabilities、seccomp 等）。\n\n有了运行时规范，上层工具（Docker、containerd、Kubernetes）只需要准备 bundle，具体怎么创建容器交给 runc、crun、runsc、Kata 这类实现。",
    aliases: ["OCI", "OCI 规范", "OCI runtime spec", "OCI 运行时规范", "config.json"],
    source: {
      label: "opencontainers/runtime-spec",
      url: "https://github.com/opencontainers/runtime-spec",
    },
  },
  {
    id: "runc",
    title: "runc",
    subtitle: "OCI 参考运行时",
    definition:
      "OCI 运行时规范的参考实现，一个命令行程序。它读取 bundle 里的 config.json，调用 clone/unshare 建 namespace、写 cgroup 文件、挂载根文件系统、丢弃 capabilities、加载 seccomp 过滤器，最后 exec 用户指定的程序。\n\nDocker 的调用链是 dockerd 交给 containerd，containerd 为每个容器启动一个 containerd-shim-runc-v2，再由 shim 调用 runc。runc 建好容器就退出，容器进程的父进程是 shim。",
    aliases: ["runc", "containerd-shim", "containerd"],
    source: {
      label: "opencontainers/runc",
      url: "https://github.com/opencontainers/runc",
    },
  },
  {
    id: "micro-vm",
    title: "microVM",
    subtitle: "微虚拟机",
    definition:
      "只保留运行一个工作负载所需最少设备的虚拟机。它和普通虚拟机一样有自己的客户机内核，隔离边界是硬件虚拟化；与普通虚拟机不同的是，它去掉了 BIOS、PCI 枚举、USB、显卡等大部分模拟设备，所以启动快、每台的额外内存小，适合一个任务一台。\n\nFirecracker 是这一类的代表，Cloud Hypervisor 和 Kata Containers 使用的 Dragonball 也属于同一思路。",
    aliases: ["microVM", "MicroVM", "microVMs", "微虚拟机"],
  },
  {
    id: "kvm",
    title: "KVM",
    subtitle: "Kernel-based Virtual Machine",
    definition:
      "Linux 内核自带的虚拟化模块，把 CPU 的硬件虚拟化扩展（Intel VT-x、AMD-V、ARM 的虚拟化扩展）通过 /dev/kvm 暴露给用户态。用户态的虚拟机监视器（VMM，例如 QEMU、Firecracker、Cloud Hypervisor）负责设备模拟和管理，客户机代码则直接在 CPU 上运行。\n\n在没有 /dev/kvm 的环境（例如没有开嵌套虚拟化的云主机或普通容器）里，这一类 VMM 都无法启动。",
    aliases: ["KVM", "/dev/kvm"],
    source: {
      label: "Wikipedia: Kernel-based Virtual Machine",
      url: "https://en.wikipedia.org/wiki/Kernel-based_Virtual_Machine",
    },
  },
  {
    id: "firecracker",
    title: "Firecracker",
    subtitle: "AWS 开源的微虚拟机 VMM",
    definition:
      "AWS 用 Rust 编写的虚拟机监视器，基于 KVM 创建微虚拟机，服务于 AWS Lambda 和 Fargate。它只模拟 virtio-net、virtio-block、vsock、串口和一个用于重启的部分键盘控制器，通过一个 REST API socket 配置。\n\n官方规范给出的数字是：VMM 启动到 API 可用约 8 CPU 毫秒；1 vCPU、128 MiB 的微虚拟机，VMM 内存开销不超过 5 MiB，从 InstanceStart 到客户机 /sbin/init 不超过 125 毫秒。生产环境应通过 jailer 启动，由它设置 cgroup、namespace、chroot 并降权。",
    aliases: ["Firecracker", "jailer"],
    source: {
      label: "firecracker-microvm/firecracker SPECIFICATION.md",
      url: "https://github.com/firecracker-microvm/firecracker/blob/main/SPECIFICATION.md",
    },
  },
  {
    id: "gvisor",
    title: "gVisor",
    subtitle: "用户态应用内核",
    definition:
      "Google 开源的容器隔离方案，核心是用 Go 写的 Sentry：它在用户态重新实现 Linux 系统调用接口，容器里程序发出的系统调用被平台层（默认 systrap，基于 seccomp 的 SECCOMP_RET_TRAP；也可用 KVM）截获后交给 Sentry 处理，不直接透传给宿主内核。文件访问由独立的 Gofer 进程代理。\n\ngVisor 以 OCI 运行时 runsc 的形式接入 Docker 和 containerd。代价是系统调用密集的负载变慢，部分冷门内核接口没有实现。",
    aliases: ["gVisor", "runsc", "Sentry"],
    source: {
      label: "gVisor security model",
      url: "https://gvisor.dev/docs/architecture_guide/security/",
    },
  },
  {
    id: "virtio",
    title: "virtio",
    subtitle: "半虚拟化设备标准",
    definition:
      "一套虚拟设备接口标准。客户机内核知道自己跑在虚拟机里，用约定好的共享内存环形队列（virtqueue）和 VMM 交换数据，而不是去模拟一块真实网卡或磁盘的寄存器行为。常见的有 virtio-net、virtio-blk、virtio-vsock。\n\n设备模型越小，VMM 里能被客户机触达的代码越少，这是微虚拟机只保留 virtio 设备的主要理由。",
    aliases: ["virtio", "VirtIO", "virtio-net", "virtio-block", "virtio-blk"],
    source: {
      label: "OASIS VIRTIO specification",
      url: "https://docs.oasis-open.org/virtio/virtio/v1.2/virtio-v1.2.html",
    },
  },
  {
    id: "nsenter",
    title: "nsenter",
    subtitle: "进入另一个进程的 namespace",
    definition:
      "util-linux 里的命令，用 setns 系统调用把当前进程加入目标进程（-t PID）的某几个 namespace，再执行指定程序。-n 进入 network namespace，-m 进入 mount namespace，-p 进入 PID namespace。\n\n它的价值在于用宿主上的排障工具去看容器内部：容器镜像里没有 ss、ip、strace 时，nsenter -t PID -n ss -tlnp 仍然能列出容器里监听的端口。",
    aliases: ["nsenter", "setns"],
    source: {
      label: "man7.org: nsenter(1)",
      url: "https://man7.org/linux/man-pages/man1/nsenter.1.html",
    },
  },
  {
    id: "strace",
    title: "strace",
    subtitle: "系统调用跟踪",
    definition:
      "基于 ptrace 的诊断工具，打印目标进程发出的每个系统调用、参数和返回值。-f 跟随 fork 出来的子进程，-e trace=openat,connect 只看指定调用，-o 写到文件，-p 挂到已在运行的进程上。\n\n程序报错信息含糊时，失败的那个系统调用和它的 errno（ENOENT、EACCES、EPERM、ENETUNREACH 等）通常就是答案。在容器里使用需要 ptrace 权限，seccomp 或 capabilities 可能会拦下它。",
    aliases: ["strace", "ptrace"],
    source: {
      label: "man7.org: strace(1)",
      url: "https://man7.org/linux/man-pages/man1/strace.1.html",
    },
  },
];
