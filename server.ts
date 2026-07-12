import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";

interface DeviceTelemetry {
  deviceId: string;
  deviceName: string;
  role: "director" | "camera";
  battery: number; // 0 to 100
  storage: number; // available storage in GB
  signalStrength: number; // 0 to 100 (percentage/quality)
  status: "idle" | "recording" | "paused" | "offline";
  latency: number; // round-trip time in ms
  lastSeen: number; // timestamp
}

interface Highlight {
  id: string;
  name: string;
  timestamp: number; // epoch
  gameTimeMs: number; // relative to current recording start
  take: number;
}

interface Room {
  roomId: string;
  recordingState: "idle" | "recording" | "paused";
  startTime: number | null; // epoch when recording started
  pausedTime: number | null; // epoch when paused
  accumulatedTime: number; // accumulated time from previous intervals in this take
  currentTake: number;
  devices: { [deviceId: string]: DeviceTelemetry };
  highlights: Highlight[];
  sseClients: Array<{
    deviceId: string;
    res: express.Response;
  }>;
}

const app = express();
const PORT = 3000;

app.use(express.json());

// In-memory Room database
const rooms: { [roomId: string]: Room } = {};

// Helper to generate custom room codes
function generateRoomId(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // clear readable chars
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `SYNC-${code}`;
}

// Helper to notify all SSE clients in a room
function broadcastToRoom(roomId: string, eventName: string, data: any) {
  const room = rooms[roomId];
  if (!room) return;

  room.sseClients.forEach((client) => {
    try {
      client.res.write(`event: ${eventName}\n`);
      client.res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch (e) {
      console.error(`Failed to send SSE to device ${client.deviceId} in room ${roomId}`, e);
    }
  });
}

// Cleanup inactive rooms/devices every 30 seconds
setInterval(() => {
  const now = Date.now();
  Object.keys(rooms).forEach((roomId) => {
    const room = rooms[roomId];
    
    // Flag devices as offline if we haven't seen them for 6 seconds
    Object.keys(room.devices).forEach((deviceId) => {
      const dev = room.devices[deviceId];
      if (now - dev.lastSeen > 6000 && dev.status !== "offline") {
        dev.status = "offline";
        console.log(`Device ${dev.deviceName} (${deviceId}) marked offline in room ${roomId}`);
        broadcastToRoom(roomId, "device_updated", dev);
      }
    });

    // Delete room entirely if empty or director-less for more than 30 minutes
    const hasActiveDevice = Object.values(room.devices).some(
      (dev) => now - dev.lastSeen < 180000 // 3 minutes
    );
    if (!hasActiveDevice && room.sseClients.length === 0) {
      delete rooms[roomId];
      console.log(`Cleaned up stale, empty room: ${roomId}`);
    }
  }, 30000);
});

// API Routes

// 1. Create a new room
app.post("/api/rooms", (req, res) => {
  const roomId = generateRoomId();
  rooms[roomId] = {
    roomId,
    recordingState: "idle",
    startTime: null,
    pausedTime: null,
    accumulatedTime: 0,
    currentTake: 1,
    devices: {},
    highlights: [],
    sseClients: [],
  };
  console.log(`Room created: ${roomId}`);
  res.json({ success: true, roomId });
});

// 2. Room Status
app.get("/api/rooms/:roomId/status", (req, res) => {
  const { roomId } = req.params;
  const room = rooms[roomId];
  if (!room) {
    return res.status(404).json({ error: "Room not found" });
  }

  // Calculate dynamic recording duration
  let durationMs = room.accumulatedTime;
  if (room.recordingState === "recording" && room.startTime) {
    durationMs += Date.now() - room.startTime;
  }

  res.json({
    roomId: room.roomId,
    recordingState: room.recordingState,
    currentTake: room.currentTake,
    startTime: room.startTime,
    pausedTime: room.pausedTime,
    durationMs,
    devices: Object.values(room.devices),
    highlights: room.highlights,
  });
});

// 3. Register or Join a Room as Device
app.post("/api/rooms/:roomId/join", (req, res) => {
  const { roomId } = req.params;
  const { deviceId, deviceName, role, battery, storage, signalStrength } = req.body;

  if (!deviceId || !deviceName || !role) {
    return res.status(400).json({ error: "Missing required parameters" });
  }

  let room = rooms[roomId];
  // Auto-create room if it's the director trying to host
  if (!room && role === "director") {
    room = {
      roomId,
      recordingState: "idle",
      startTime: null,
      pausedTime: null,
      accumulatedTime: 0,
      currentTake: 1,
      devices: {},
      highlights: [],
      sseClients: [],
    };
    rooms[roomId] = room;
  }

  if (!room) {
    return res.status(404).json({ error: "Room not found. Check the code!" });
  }

  const device: DeviceTelemetry = {
    deviceId,
    deviceName,
    role,
    battery: battery ?? 100,
    storage: storage ?? 64,
    signalStrength: signalStrength ?? 100,
    status: room.recordingState === "recording" ? "recording" : room.recordingState === "paused" ? "paused" : "idle",
    latency: 0,
    lastSeen: Date.now(),
  };

  room.devices[deviceId] = device;
  console.log(`Device joined: ${deviceName} (${role}) in room ${roomId}`);

  // Broadcast join to existing clients
  broadcastToRoom(roomId, "device_joined", device);

  res.json({
    success: true,
    roomId,
    recordingState: room.recordingState,
    currentTake: room.currentTake,
    durationMs: room.accumulatedTime,
    highlights: room.highlights,
  });
});

// 4. Update Device Telemetry
app.post("/api/rooms/:roomId/telemetry", (req, res) => {
  const { roomId } = req.params;
  const { deviceId, battery, storage, signalStrength, status, latency } = req.body;

  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: "Room not found" });

  const device = room.devices[deviceId];
  if (!device) return res.status(404).json({ error: "Device not registered in this room" });

  device.battery = battery ?? device.battery;
  device.storage = storage ?? device.storage;
  device.signalStrength = signalStrength ?? device.signalStrength;
  device.status = status ?? device.status;
  device.latency = latency ?? device.latency;
  device.lastSeen = Date.now();

  // Notify of telemetry updates
  broadcastToRoom(roomId, "device_updated", device);

  res.json({ success: true });
});

// 5. Control Room Action (Director Controls)
app.post("/api/rooms/:roomId/control", (req, res) => {
  const { roomId } = req.params;
  const { action, label, timestamp } = req.body;

  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: "Room not found" });

  const cmdTimestamp = timestamp || Date.now();

  console.log(`Control Action in Room ${roomId}: ${action} (at ${cmdTimestamp})`);

  if (action === "start") {
    room.recordingState = "recording";
    room.startTime = cmdTimestamp;
    room.accumulatedTime = 0; // reset active count for new take

    // Force all connected active devices into recording state
    Object.keys(room.devices).forEach((id) => {
      if (room.devices[id].status !== "offline") {
        room.devices[id].status = "recording";
      }
    });

    broadcastToRoom(roomId, "control_event", {
      action: "start",
      timestamp: cmdTimestamp,
      take: room.currentTake,
    });
  } else if (action === "stop") {
    let finalDuration = room.accumulatedTime;
    if (room.recordingState === "recording" && room.startTime) {
      finalDuration += cmdTimestamp - room.startTime;
    }

    room.recordingState = "idle";
    room.startTime = null;
    room.pausedTime = null;
    room.accumulatedTime = 0;

    Object.keys(room.devices).forEach((id) => {
      if (room.devices[id].status !== "offline") {
        room.devices[id].status = "idle";
      }
    });

    broadcastToRoom(roomId, "control_event", {
      action: "stop",
      timestamp: cmdTimestamp,
      durationMs: finalDuration,
      take: room.currentTake,
    });

    // Increment take for next recording
    room.currentTake += 1;
  } else if (action === "pause") {
    if (room.recordingState === "recording" && room.startTime) {
      room.recordingState = "paused";
      room.pausedTime = cmdTimestamp;
      room.accumulatedTime += cmdTimestamp - room.startTime;
      room.startTime = null;

      Object.keys(room.devices).forEach((id) => {
        if (room.devices[id].status !== "offline") {
          room.devices[id].status = "paused";
        }
      });

      broadcastToRoom(roomId, "control_event", {
        action: "pause",
        timestamp: cmdTimestamp,
      });
    }
  } else if (action === "resume") {
    if (room.recordingState === "paused") {
      room.recordingState = "recording";
      room.startTime = cmdTimestamp;
      room.pausedTime = null;

      Object.keys(room.devices).forEach((id) => {
        if (room.devices[id].status !== "offline") {
          room.devices[id].status = "recording";
        }
      });

      broadcastToRoom(roomId, "control_event", {
        action: "resume",
        timestamp: cmdTimestamp,
      });
    }
  } else if (action === "highlight") {
    // Determine relative timing offset for this highlight marker
    let gameTimeMs = room.accumulatedTime;
    if (room.recordingState === "recording" && room.startTime) {
      gameTimeMs += cmdTimestamp - room.startTime;
    }

    const highlight: Highlight = {
      id: Math.random().toString(36).substring(2, 9),
      name: label || `Highlight #${room.highlights.length + 1}`,
      timestamp: cmdTimestamp,
      gameTimeMs,
      take: room.currentTake,
    };

    room.highlights.push(highlight);

    broadcastToRoom(roomId, "control_event", {
      action: "highlight",
      highlight,
    });
  }

  res.json({
    success: true,
    recordingState: room.recordingState,
    currentTake: room.currentTake,
    startTime: room.startTime,
  });
});

// 6. SSE Event Stream for Live Sync
app.get("/api/rooms/:roomId/events", (req, res) => {
  const { roomId } = req.params;
  const deviceId = (req.query.deviceId as string) || "anonymous";

  const room = rooms[roomId];
  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  // Set response headers for EventStream
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
  });

  res.write("retry: 1000\n\n");

  // Add client to sse clients list
  const clientObj = { deviceId, res };
  room.sseClients.push(clientObj);
  console.log(`SSE client connected: ${deviceId} in room ${roomId}. Active clients: ${room.sseClients.length}`);

  // Send initial setup confirmation
  res.write(`event: connected\n`);
  res.write(`data: ${JSON.stringify({ deviceId, roomId, recordingState: room.recordingState })}\n\n`);

  // Keep connection alive with periodic heartbeats (pings)
  const heartbeatInterval = setInterval(() => {
    try {
      res.write("event: ping\n");
      res.write(`data: ${Date.now()}\n\n`);
    } catch (e) {
      // client connection likely dropped, handled by close listener
    }
  }, 15000);

  req.on("close", () => {
    clearInterval(heartbeatInterval);
    room.sseClients = room.sseClients.filter((c) => c !== clientObj);
    console.log(`SSE client disconnected: ${deviceId} from room ${roomId}. Active clients: ${room.sseClients.length}`);
  });
});

// Serve Vite SPA
const startServer = async () => {
  // Integrate Vite for dev
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Production serving from dist
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`SportSync backend server running on http://localhost:${PORT}`);
  });
};

startServer();
