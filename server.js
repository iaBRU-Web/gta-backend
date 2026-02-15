const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(cors());
app.use(express.json());

// Game state
const players = new Map();
const gameState = {
  players: [],
  vehicles: [],
  projectiles: [],
  zombies: [],
  pickups: []
};

// Admin credentials (in production, use environment variables and hashing)
const ADMIN_PASSWORD = 'admin123';
let adminConnections = new Set();

// Broadcast to all players
function broadcast(data, excludeId = null) {
  const message = JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN && 
        client.playerId !== excludeId &&
        !client.isAdmin) {
      client.send(message);
    }
  });
}

// Broadcast to admin panels
function broadcastToAdmins(data) {
  const message = JSON.stringify(data);
  adminConnections.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}

// WebSocket connection handler
wss.on('connection', (ws) => {
  console.log('New connection');
  
  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      
      // Handle admin authentication
      if (data.type === 'admin_auth') {
        if (data.password === ADMIN_PASSWORD) {
          ws.isAdmin = true;
          adminConnections.add(ws);
          ws.send(JSON.stringify({
            type: 'admin_authenticated',
            players: Array.from(players.values())
          }));
          console.log('Admin authenticated');
        } else {
          ws.send(JSON.stringify({ type: 'admin_auth_failed' }));
        }
        return;
      }
      
      // Handle admin commands
      if (ws.isAdmin) {
        handleAdminCommand(ws, data);
        return;
      }
      
      // Handle player join
      if (data.type === 'join') {
        const playerId = generateId();
        ws.playerId = playerId;
        
        const player = {
          id: playerId,
          name: data.name || 'Player',
          position: data.position || { x: 0, y: 0, z: 0 },
          rotation: 0,
          health: 100,
          kills: 0,
          vehicle: null,
          weapon: 'rifle',
          team: Math.random() > 0.5 ? 'red' : 'blue',
          alive: true,
          joinedAt: Date.now()
        };
        
        players.set(playerId, player);
        
        // Send current game state to new player
        ws.send(JSON.stringify({
          type: 'init',
          playerId: playerId,
          players: Array.from(players.values()),
          gameState: gameState
        }));
        
        // Notify all other players
        broadcast({
          type: 'player_joined',
          player: player
        }, playerId);
        
        // Notify admins
        broadcastToAdmins({
          type: 'player_joined',
          player: player,
          totalPlayers: players.size
        });
        
        console.log(`Player ${player.name} (${playerId}) joined. Total: ${players.size}`);
      }
      
      // Handle player updates
      else if (data.type === 'update') {
        const player = players.get(ws.playerId);
        if (player) {
          Object.assign(player, data.data);
          player.lastUpdate = Date.now();
          
          // Broadcast to other players
          broadcast({
            type: 'player_update',
            playerId: ws.playerId,
            data: data.data
          }, ws.playerId);
        }
      }
      
      // Handle shooting
      else if (data.type === 'shoot') {
        broadcast({
          type: 'player_shoot',
          playerId: ws.playerId,
          weapon: data.weapon,
          position: data.position,
          direction: data.direction
        }, ws.playerId);
      }
      
      // Handle vehicle enter/exit
      else if (data.type === 'vehicle') {
        const player = players.get(ws.playerId);
        if (player) {
          player.vehicle = data.vehicleId;
          broadcast({
            type: 'vehicle_change',
            playerId: ws.playerId,
            vehicleId: data.vehicleId
          }, ws.playerId);
        }
      }
      
      // Handle player damage
      else if (data.type === 'damage') {
        const targetPlayer = players.get(data.targetId);
        if (targetPlayer) {
          targetPlayer.health -= data.amount;
          
          if (targetPlayer.health <= 0) {
            targetPlayer.health = 0;
            targetPlayer.alive = false;
            
            const attacker = players.get(ws.playerId);
            if (attacker) {
              attacker.kills++;
            }
            
            broadcast({
              type: 'player_killed',
              killerId: ws.playerId,
              victimId: data.targetId,
              killerName: attacker ? attacker.name : 'Unknown',
              victimName: targetPlayer.name
            });
          } else {
            broadcast({
              type: 'player_damaged',
              playerId: data.targetId,
              health: targetPlayer.health
            });
          }
        }
      }
      
      // Handle player respawn
      else if (data.type === 'respawn') {
        const player = players.get(ws.playerId);
        if (player) {
          player.health = 100;
          player.alive = true;
          player.position = data.position || { x: 0, y: 0, z: 0 };
          
          broadcast({
            type: 'player_respawned',
            playerId: ws.playerId,
            position: player.position
          }, ws.playerId);
        }
      }
      
      // Handle chat messages
      else if (data.type === 'chat') {
        const player = players.get(ws.playerId);
        if (player) {
          broadcast({
            type: 'chat',
            playerId: ws.playerId,
            playerName: player.name,
            message: data.message,
            timestamp: Date.now()
          });
        }
      }
      
    } catch (err) {
      console.error('Message error:', err);
    }
  });
  
  ws.on('close', () => {
    if (ws.isAdmin) {
      adminConnections.delete(ws);
      console.log('Admin disconnected');
    } else if (ws.playerId) {
      const player = players.get(ws.playerId);
      players.delete(ws.playerId);
      
      broadcast({
        type: 'player_left',
        playerId: ws.playerId
      });
      
      broadcastToAdmins({
        type: 'player_left',
        playerId: ws.playerId,
        totalPlayers: players.size
      });
      
      console.log(`Player ${player?.name} (${ws.playerId}) left. Total: ${players.size}`);
    }
  });
  
  ws.on('error', (error) => {
    console.error('WebSocket error:', error);
  });
});

// Admin command handler
function handleAdminCommand(ws, data) {
  switch (data.type) {
    case 'kick_player':
      const player = players.get(data.playerId);
      if (player) {
        // Find and close player's connection
        wss.clients.forEach(client => {
          if (client.playerId === data.playerId) {
            client.close();
          }
        });
        
        broadcast({
          type: 'player_kicked',
          playerId: data.playerId,
          reason: data.reason || 'Kicked by admin'
        });
      }
      break;
      
    case 'broadcast_message':
      broadcast({
        type: 'admin_message',
        message: data.message
      });
      break;
      
    case 'get_stats':
      ws.send(JSON.stringify({
        type: 'stats',
        totalPlayers: players.size,
        players: Array.from(players.values())
      }));
      break;
  }
}

// REST endpoints
app.get('/api/status', (req, res) => {
  res.json({
    status: 'online',
    players: players.size,
    uptime: process.uptime()
  });
});

app.get('/api/players', (req, res) => {
  res.json({
    players: Array.from(players.values())
  });
});

// Health check endpoint for Vercel
app.get('/', (req, res) => {
  res.json({ 
    message: 'BRU GTA Backend Server',
    status: 'running',
    players: players.size 
  });
});

// Utility functions
function generateId() {
  return Math.random().toString(36).substr(2, 9);
}

// Cleanup inactive players (every 30 seconds)
setInterval(() => {
  const now = Date.now();
  players.forEach((player, id) => {
    if (now - player.lastUpdate > 60000) { // 1 minute timeout
      players.delete(id);
      broadcast({
        type: 'player_left',
        playerId: id
      });
    }
  });
}, 30000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`BRU GTA Backend running on port ${PORT}`);
  console.log(`Admin password: ${ADMIN_PASSWORD}`);
});
