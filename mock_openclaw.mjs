import * as http from 'http';

let currentStatus = 'idle';

const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');

    if (req.url === '/status' && req.method === 'GET') {
        const responseData = {
            status: currentStatus,
            message: currentStatus === 'coding' ? 'Writing code...' : undefined
        };
        res.writeHead(200);
        res.end(JSON.stringify(responseData));
    } else if (req.url?.startsWith('/set/') && req.method === 'GET') {
        const newStatus = req.url.split('/')[2];
        if (['idle', 'thinking', 'coding', 'error'].includes(newStatus)) {
            currentStatus = newStatus;
            res.writeHead(200);
            res.end(JSON.stringify({ success: true, newStatus }));
        } else {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'Invalid status' }));
        }
    } else {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Not found' }));
    }
});

const PORT = 8000;
server.listen(PORT, '127.0.0.1', () => {
    console.log(`OpenClaw Mock Server testing on http://127.0.0.1:${PORT}`);
    console.log(`To change status, visit http://127.0.0.1:${PORT}/set/idle or thinking or coding`);
});
