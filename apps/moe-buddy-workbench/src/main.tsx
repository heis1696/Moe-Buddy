import { createRoot } from "react-dom/client";

import { registerBuiltinNodes } from "@/components/canvas/nodes/builtin-nodes";
import { App } from "./app";
import { setupAssistantBridge } from "./workbench/assistant-bridge";
import { setupDesktopBridge } from "./workbench/desktop-glue";
import { setupGenerationBridge } from "./workbench/generation-bridge";
import { setupMcpBridge } from "./workbench/mcp-bridge";
import { setupToolsBridge } from "./workbench/tools-bridge";
import "./styles/globals.css";

registerBuiltinNodes();

// ?desktop=1 时安装桌面桥（ready 握手、编辑门、主题跟随）；独立浏览器不受影响。
setupDesktopBridge();
setupGenerationBridge();
// W2c 图工具桥复用同一 W2a session，无第二套 ready/attach；由父页推送工具状态。
setupToolsBridge();
// 助手与 MCP 只发各自控制命令；图读取/修改仍由上面的共用工具泵执行。
setupAssistantBridge();
setupMcpBridge();

createRoot(document.getElementById("root")!).render(<App />);
