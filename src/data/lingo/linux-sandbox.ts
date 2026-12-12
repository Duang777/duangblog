import type { LingoTerm } from "./types";

/** Linux 专栏 · namespace 与本地沙箱 domain pack. */
export const LINUX_SANDBOX_LINGO: LingoTerm[] = [
  {
    id: "linux-namespace",
    title: "Linux namespace",
    subtitle: "命名空间",
    definition:
      "Linux 内核把某一类全局资源包装成一层抽象，让 namespace 内的进程以为自己独占一份资源实例，对它的修改只在同一 namespace 内可见。目前共有八种：mount、UTS、IPC、PID、network、user、cgroup、time。\n\n接口只有 clone、unshare、setns 三个系统调用；进程所在的 namespace 暴露在 /proc/<pid>/ns/ 下。namespace 只改变进程看到的范围，不限制资源用量，限制用量是 cgroup 的职责。",
    aliases: ["Linux namespace", "命名空间（Namespace）", "Linux 命名空间"],
    source: {
      label: "Wikipedia: Linux namespaces",
      url: "https://en.wikipedia.org/wiki/Linux_namespaces",
    },
  },
  {
    id: "user-namespace",
    title: "User namespace",
    subtitle: "用户命名空间",
    definition:
      "隔离用户 ID、组 ID 和能力集归属的 namespace。从 Linux 3.8 起，普通用户无需特权即可创建；新 namespace 中的第一个进程在其中拥有完整能力集，可以继续创建归属于它的 mount、network、PID 等 namespace。\n\nnamespace 内外的 uid 对应关系写在 /proc/<pid>/uid_map。内核对宿主机资源做权限检查时使用映射回去的 uid，因此 namespace 内的 root 不能越过宿主机上原有的权限。",
    aliases: ["user namespace", "User namespace", "用户命名空间"],
    source: {
      label: "man7: user_namespaces(7)",
      url: "https://man7.org/linux/man-pages/man7/user_namespaces.7.html",
    },
  },
  {
    id: "mount-namespace",
    title: "Mount namespace",
    subtitle: "挂载命名空间",
    definition:
      "让进程拥有一份私有挂载表的 namespace，clone 标志为 CLONE_NEWNS。在其中执行的挂载、卸载和 pivot_root 不影响宿主机。\n\n沙箱的文件系统视图通常在它上面用绑定挂载、只读重挂载和 pivot_root 搭建：根目录只读，工作目录可写，敏感路径用 tmpfs 或 /dev/null 覆盖。",
    aliases: ["mount namespace", "Mount namespace", "挂载命名空间"],
    source: {
      label: "man7: mount_namespaces(7)",
      url: "https://man7.org/linux/man-pages/man7/mount_namespaces.7.html",
    },
  },
  {
    id: "network-namespace",
    title: "Network namespace",
    subtitle: "网络命名空间",
    definition:
      "隔离网卡、IP 地址、路由表、端口和防火墙规则的 namespace。新建的 network namespace 里只有一块回环网卡，没有任何通往外部的路由。\n\n它提供的是全有或全无的隔离，无法按域名放行；Agent 沙箱通常先整体断网，再通过绑定进来的 Unix socket 把流量交给沙箱外的代理。",
    aliases: ["network namespace", "Network namespace", "网络命名空间"],
    source: {
      label: "man7: network_namespaces(7)",
      url: "https://man7.org/linux/man-pages/man7/network_namespaces.7.html",
    },
  },
  {
    id: "bubblewrap",
    title: "bubblewrap",
    subtitle: "bwrap",
    definition:
      "Flatpak 使用的底层沙箱工具，可执行文件名为 bwrap。它本身不发明隔离机制，而是把 namespace、绑定挂载、pivot_root、能力集清空、no_new_privs 和 seccomp 按正确顺序组合起来，用命令行参数交给调用者声明。\n\n可以以 setuid 方式运行，也可以在允许无特权 user namespace 的系统上以普通程序运行。默认创建的沙箱几乎为空，安全策略完全由调用者决定。",
    aliases: ["bubblewrap", "Bubblewrap", "bwrap"],
    source: {
      label: "GitHub: containers/bubblewrap",
      url: "https://github.com/containers/bubblewrap",
    },
  },
  {
    id: "seccomp",
    title: "seccomp",
    subtitle: "系统调用过滤",
    definition:
      "Linux 内核的系统调用过滤机制。过滤模式（seccomp-bpf）下，进程安装一段 BPF 程序，内核在每次系统调用时按调用号和参数决定放行、返回错误码或杀死进程。过滤器被子进程继承，只能追加不能移除。\n\n普通用户安装过滤器之前必须先设置 no_new_privs。seccomp 只能看到寄存器里的参数，看不到指针指向的内容，因此无法按文件路径或 socket 路径过滤。",
    aliases: ["seccomp", "seccomp-bpf", "Seccomp"],
    source: {
      label: "Wikipedia: seccomp",
      url: "https://en.wikipedia.org/wiki/Seccomp",
    },
  },
  {
    id: "linux-capabilities",
    title: "Linux capabilities",
    subtitle: "能力集",
    definition:
      "把传统 root 特权拆成四十多项独立能力的机制，例如 CAP_SYS_ADMIN、CAP_NET_ADMIN、CAP_SYS_PTRACE。每个进程有有效集、许可集、边界集等几组能力；边界集决定进程及其后代今后最多能获得哪些能力。\n\n能力是相对于 user namespace 的：进程在自己创建的 user namespace 内可以拥有全部能力，但对归属于宿主机初始 user namespace 的资源没有任何额外权限。",
    aliases: ["能力（Capabilities）", "Linux capabilities", "能力边界集"],
    source: {
      label: "man7: capabilities(7)",
      url: "https://man7.org/linux/man-pages/man7/capabilities.7.html",
    },
  },
  {
    id: "no-new-privs",
    title: "no_new_privs",
    subtitle: "禁止提权标志",
    definition:
      "通过 prctl(PR_SET_NO_NEW_PRIVS) 设置的进程标志。设置后，该进程及其所有后代在 execve 时不再通过 setuid、setgid 或文件能力获得额外权限。标志只能打开、不能关闭，并被子进程继承。\n\n它也是普通用户安装 seccomp 过滤器的前提，用来防止先伪造系统调用失败、再执行 setuid 程序的提权手法。",
    aliases: ["no_new_privs", "NO_NEW_PRIVS", "PR_SET_NO_NEW_PRIVS", "NoNewPrivs"],
    source: {
      label: "Linux kernel docs: No New Privileges Flag",
      url: "https://docs.kernel.org/userspace-api/no_new_privs.html",
    },
  },
  {
    id: "socat",
    title: "socat",
    subtitle: "双向数据中继",
    definition:
      "通用的双向数据中继工具，可以把两种任意类型的地址首尾相接，例如 TCP 端口、Unix socket、文件、管道或子进程的标准输入输出。\n\n在 Agent 沙箱里常见的用法是 TCP-LISTEN 转 UNIX-CONNECT：在断网的沙箱内监听本地端口，把每个连接转到绑定挂载进来的 Unix socket，再由沙箱外的代理接手。",
    aliases: ["socat", "Socat"],
    source: {
      label: "socat documentation",
      url: "http://www.dest-unreach.org/socat/doc/socat.html",
    },
  },
  {
    id: "unix-domain-socket",
    title: "Unix domain socket",
    subtitle: "本机套接字",
    definition:
      "只在同一台机器的进程之间通信的套接字，地址族为 AF_UNIX，通常以文件形式存在于文件系统中。连接它不经过网卡和路由，因此 network namespace 隔离不了它，只要能访问对应的 socket 文件即可连接。\n\nDocker 守护进程、ssh-agent、D-Bus 等高权限服务常监听在 Unix socket 上，所以沙箱通常要限制沙箱内进程创建或连接 Unix socket。",
    aliases: ["Unix domain socket", "Unix socket", "AF_UNIX"],
    source: {
      label: "Wikipedia: Unix domain socket",
      url: "https://en.wikipedia.org/wiki/Unix_domain_socket",
    },
  },
  {
    id: "landlock",
    title: "Landlock",
    subtitle: "无特权访问控制",
    definition:
      "Linux 5.13 引入的无特权访问控制模块。进程可以为自己声明一组文件系统访问规则，之后自己和后代都受其约束；较新的 ABI 还支持限制 TCP 绑定和连接的端口。\n\n它不需要 user namespace，因此在禁用无特权 user namespace 的系统上也可用；规则能力随内核 ABI 版本增长，网络只能按端口而不能按域名控制。",
    aliases: ["Landlock"],
    source: {
      label: "Linux kernel docs: Landlock",
      url: "https://docs.kernel.org/userspace-api/landlock.html",
    },
  },
  {
    id: "sandbox-exec",
    title: "sandbox-exec",
    subtitle: "macOS Seatbelt",
    definition:
      "macOS 沙箱机制 Seatbelt 的命令行入口。调用者用 SBPL（Scheme 风格的策略语言）写一份配置，sandbox-exec 在执行命令前把它编译并加载到内核，之后命令的文件、网络和进程操作都由内核按配置逐次检查。\n\n它可以直接只放行连接 localhost 上的某个端口，也可以按路径放行 Unix socket。苹果早已将它标记为弃用，但目前仍可使用。",
    aliases: ["sandbox-exec", "Seatbelt"],
  },
];
