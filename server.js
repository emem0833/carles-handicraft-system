const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = 5002;

// --- DATABASE CONNECTION ---
const db = mysql.createPool({
    host: 'localhost',
    user: 'root',       
    password: '',       
    database: 'carles_handicraft_system' 
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// ============ FILE UPLOAD SETUP (MULTER) ============
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir);
}

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});

const upload = multer({ storage: storage });
app.use('/uploads', express.static(uploadDir));

// ============ AUTH MIDDLEWARE ============
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Access denied' });
    
    jwt.verify(token, 'carles-secret-key-2024', (err, user) => {
        if (err) return res.status(403).json({ error: 'Invalid token' });
        req.user = user;
        next();
    });
};

// ============ AUDIT LOG HELPER ============
async function logActivity(req, action, entity, entityId, details) {
    try {
        const userId = req.user?.id || null;
        const username = req.user?.username || req.user?.email || 'system';
        const entityName = details?.title || details?.name || details?.status || null;

        await db.query(
            'INSERT INTO activity_log (user_id, username, action, entity, entity_id, details) VALUES (?, ?, ?, ?, ?, ?)',
            [userId, username, action, entity, entityId, entityName]
        );
    } catch (e) {
        console.error('Activity log error:', e.message);
    }
}

// ============ GEOCODER HELPER ============
async function geocodeBarangay(barangay, address) {
    const query = address || barangay;
    if (!query) return null;
    const queries = [
        `${query}, Carles, Iloilo, Philippines`,
        `${barangay || query}, Carles, Philippines`,
        `Carles, Iloilo, Philippines`
    ];
    for (const q of queries) {
        try {
            const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}&limit=1`;
            const resp = await fetch(url, {
                headers: { 'User-Agent': 'CarlesHandicraftSystem/1.0 (lgucarlestourism@gmail.com)' }
            });
            const data = await resp.json();
            if (Array.isArray(data) && data.length > 0) {
                return {
                    lat: parseFloat(data[0].lat).toFixed(6),
                    lng: parseFloat(data[0].lon).toFixed(6)
                };
            }
        } catch (e) {
            console.error('Geocode error for query:', q, e.message);
        }
        await new Promise(r => setTimeout(r, 1100));
    }
    return null;
}

// ============ ADMIN LOGIN ============
app.post('/api/admin/login', async (req, res) => {
    const { username, email, password } = req.body;
    const identifier = username || email;

    if (!identifier || !password) {
        return res.status(400).json({ error: 'Username/email and password are required' });
    }

    try {
        let [users] = await db.query(
            'SELECT * FROM users WHERE username = ? LIMIT 1',
            [identifier]
        );
        if (users.length === 0) {
            [users] = await db.query(
                'SELECT * FROM users WHERE email = ? LIMIT 1',
                [identifier]
            );
        }

        if (users.length === 0) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const user = users[0];
        const validPassword = await bcrypt.compare(password, user.password_hash);

        if (!validPassword) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const token = jwt.sign(
            { id: user.id, email: user.email, username: user.username, role: user.role },
            'carles-secret-key-2024',
            { expiresIn: '24h' }
        );

        res.json({
            token,
            user: {
                id: user.id,
                email: user.email,
                username: user.username,
                role: user.role
            }
        });
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ============ MATERIALS ============
app.get('/api/materials', async (req, res) => {
    try {
        const [materials] = await db.query('SELECT * FROM materials ORDER BY id');
        for (let material of materials) {
            const [locations] = await db.query(
                'SELECT * FROM material_locations WHERE material_id = ?',
                [material.id]
            );
            material.locations = locations;
        }
        res.json(materials);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/materials', authenticateToken, async (req, res) => {
    const { name, origin, image_url, sustainability, locations } = req.body;
    if (!name) return res.status(400).json({ error: 'Material name is required' });

    try {
        const [result] = await db.query(
            'INSERT INTO materials (name, origin, image_url, sustainability) VALUES (?, ?, ?, ?)',
            [name, origin || null, image_url || null, sustainability || null]
        );
        const materialId = result.insertId;

        if (locations && locations.length > 0) {
            for (const loc of locations) {
                if (loc.name && loc.lat && loc.lng) {
                    await db.query(
                        'INSERT INTO material_locations (material_id, location_name, latitude, longitude, address) VALUES (?, ?, ?, ?, ?)',
                        [materialId, loc.name, loc.lat, loc.lng, loc.address || '']
                    );
                }
            }
        }

        await logActivity(req, 'create', 'material', materialId, { name });
        res.json({ id: materialId, message: 'Material added successfully' });
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/materials/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const { name, origin, image_url, sustainability } = req.body;
    if (!name) return res.status(400).json({ error: 'Material name is required' });
    try {
        await db.query(
            'UPDATE materials SET name=?, origin=?, image_url=?, sustainability=? WHERE id=?',
            [name, origin || null, image_url || null, sustainability || null, id]
        );
        await logActivity(req, 'update', 'material', id, { name });
        res.json({ message: 'Material updated' });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/materials/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    try {
        const [affectedCrafts] = await db.query('SELECT id FROM crafts WHERE material_id = ?', [id]);
        const craftCount = affectedCrafts.length;

        await db.query('UPDATE crafts SET material_id = NULL WHERE material_id = ?', [id]);
        await db.query('DELETE FROM material_locations WHERE material_id = ?', [id]);
        await db.query('DELETE FROM materials WHERE id = ?', [id]);

        await logActivity(req, 'delete', 'material', id, { affectedCrafts: craftCount });
        res.json({ message: 'Material deleted', affectedCrafts: craftCount });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============ CRAFTS ============
app.get('/api/crafts', async (req, res) => {
    try {
        const [crafts] = await db.query(`
            SELECT c.*, m.name as material_name, u.username as creator_name
            FROM crafts c 
            LEFT JOIN materials m ON c.material_id = m.id
            LEFT JOIN users u ON c.user_id = u.id
            WHERE c.status IS NULL OR c.status = 'published'
            ORDER BY c.id DESC
        `);
        for (let craft of crafts) {
            const [gallery] = await db.query(
                'SELECT image_url FROM craft_gallery WHERE craft_id = ? ORDER BY display_order',
                [craft.id]
            );
            craft.gallery_images = gallery.map(g => g.image_url);
        }
        res.json(crafts);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/crafts/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await db.query('UPDATE crafts SET views = COALESCE(views, 0) + 1 WHERE id = ?', [id]);

        const [crafts] = await db.query(`
            SELECT c.*, m.name as material_name, u.username as creator_name
            FROM crafts c 
            LEFT JOIN materials m ON c.material_id = m.id
            LEFT JOIN users u ON c.user_id = u.id
            WHERE c.id = ? AND (c.status IS NULL OR c.status = 'published')
        `, [id]);

        if (crafts.length === 0) return res.status(404).json({ error: 'Craft not found' });

        const craft = crafts[0];
        const [gallery] = await db.query(
            'SELECT * FROM craft_gallery WHERE craft_id = ? ORDER BY display_order',
            [id]
        );
        const [reviews] = await db.query(
            'SELECT * FROM reviews WHERE craft_id = ? AND (status IS NULL OR status = "approved") ORDER BY created_at DESC',
            [id]
        );

        craft.gallery = gallery;
        craft.reviews = reviews;

        res.json(craft);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/crafts', authenticateToken, async (req, res) => {
    const {
        title, material_id, seller_name, seller_contact, seller_barangay,
        main_image, description, cultural_note, gallery_images,
        video_url, difficulty, time_to_make, price_min, price_max,
        size, materials_needed, steps, status
    } = req.body;

    if (!title) return res.status(400).json({ error: 'Title is required' });

    try {
        const [result] = await db.query(
            `INSERT INTO crafts 
             (title, material_id, user_id, seller_name, seller_contact, seller_barangay, 
              main_image, description, cultural_note, video_url, difficulty, time_to_make, 
              price_min, price_max, size, materials_needed, steps, status) 
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                title,
                material_id || null,
                req.user.id,
                seller_name || null,
                seller_contact || null,
                seller_barangay || null,
                main_image || null,
                description || null,
                cultural_note || null,
                video_url || null,
                difficulty || 'Beginner',
                time_to_make || null,
                price_min || null,
                price_max || null,
                size || null,
                materials_needed ? (typeof materials_needed === 'string' ? materials_needed : JSON.stringify(materials_needed)) : null,
                steps ? (typeof steps === 'string' ? steps : JSON.stringify(steps)) : null,
                status || 'published'
            ]
        );

        const craftId = result.insertId;

        if (gallery_images && gallery_images.length > 0) {
            for (let i = 0; i < gallery_images.length; i++) {
                await db.query(
                    'INSERT INTO craft_gallery (craft_id, image_url, display_order) VALUES (?, ?, ?)',
                    [craftId, gallery_images[i], i]
                );
            }
        }

        await logActivity(req, 'create', 'craft', craftId, { title });
        res.json({ id: craftId, message: 'Craft added successfully' });
    } catch (error) {
        console.error('Error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/crafts/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const {
        title, material_id, seller_name, seller_contact, seller_barangay,
        main_image, description, cultural_note, gallery_images,
        video_url, difficulty, time_to_make, price_min, price_max,
        size, materials_needed, steps, status
    } = req.body;

    if (!title) return res.status(400).json({ error: 'Title is required' });

    try {
        await db.query(
            `UPDATE crafts SET 
                title=?, material_id=?, seller_name=?, seller_contact=?, seller_barangay=?, 
                main_image=?, description=?, cultural_note=?, video_url=?, difficulty=?, 
                time_to_make=?, price_min=?, price_max=?, size=?, materials_needed=?, 
                steps=?, status=?
             WHERE id=?`,
            [
                title,
                material_id || null,
                seller_name || null,
                seller_contact || null,
                seller_barangay || null,
                main_image || null,
                description || null,
                cultural_note || null,
                video_url || null,
                difficulty || 'Beginner',
                time_to_make || null,
                price_min || null,
                price_max || null,
                size || null,
                materials_needed ? (typeof materials_needed === 'string' ? materials_needed : JSON.stringify(materials_needed)) : null,
                steps ? (typeof steps === 'string' ? steps : JSON.stringify(steps)) : null,
                status || 'published',
                id
            ]
        );

        if (gallery_images !== undefined) {
            await db.query('DELETE FROM craft_gallery WHERE craft_id = ?', [id]);
            if (gallery_images && gallery_images.length > 0) {
                for (let i = 0; i < gallery_images.length; i++) {
                    await db.query(
                        'INSERT INTO craft_gallery (craft_id, image_url, display_order) VALUES (?, ?, ?)',
                        [id, gallery_images[i], i]
                    );
                }
            }
        }

        await logActivity(req, 'update', 'craft', id, { title });
        res.json({ message: 'Craft updated' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/admin/crafts/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    try {
        const [rows] = await db.query('SELECT title FROM crafts WHERE id = ?', [id]);
        const title = rows[0]?.title || 'Unknown';

        await db.query('DELETE FROM reviews WHERE craft_id = ?', [id]);
        await db.query('DELETE FROM craft_gallery WHERE craft_id = ?', [id]);
        await db.query('DELETE FROM crafts WHERE id = ?', [id]);

        await logActivity(req, 'delete', 'craft', id, { title });
        res.json({ message: 'Craft deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============ SELLERS ============
app.get('/api/sellers', async (req, res) => {
    try {
        const [sellers] = await db.query('SELECT * FROM sellers ORDER BY id');
        res.json(sellers);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/sellers/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const [sellers] = await db.query('SELECT * FROM sellers WHERE id = ?', [id]);
        if (sellers.length === 0) return res.status(404).json({ error: 'Seller not found' });
        res.json(sellers[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/sellers', async (req, res) => {
    let { name, contact_number, barangay, address, crafts_produced, latitude, longitude, image_url, store_name, status, mayor_permit, bir_permit, dti_registration } = req.body;
    
    if (!name) return res.status(400).json({ error: 'Seller name is required' });

    if ((!latitude || !longitude) && (address || barangay)) {
        const coords = await geocodeBarangay(barangay, address);
        if (coords) {
            latitude = coords.lat;
            longitude = coords.lng;
        }
    }

    try {
        const [result] = await db.query(
            `INSERT INTO sellers 
             (name, contact_number, barangay, address, store_name, crafts_produced, latitude, longitude, image_url, status, mayor_permit, bir_permit, dti_registration) 
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                name, 
                contact_number || null, 
                barangay || null, 
                address || null, 
                store_name || null,
                crafts_produced || null, 
                latitude || null, 
                longitude || null, 
                image_url || null,
                status || 'pending',
                mayor_permit || null,
                bir_permit || null,
                dti_registration || null
            ]
        );
        
        await logActivity(req, 'create', 'seller', result.insertId, { name });
        res.json({ id: result.insertId, message: 'Seller application submitted successfully', latitude, longitude });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: error.message });
    }
});

// UPDATED: PUT route to handle all fields for editing sellers
app.put('/api/admin/sellers/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    let { name, contact_number, barangay, address, crafts_produced, latitude, longitude, image_url, store_name, status } = req.body;

    if ((!latitude || !longitude) && (address || barangay)) {
        const coords = await geocodeBarangay(barangay, address);
        if (coords) {
            latitude = coords.lat;
            longitude = coords.lng;
        }
    }

    try {
        await db.query(
            `UPDATE sellers SET 
                name = ?, 
                contact_number = ?, 
                barangay = ?, 
                address = ?, 
                store_name = ?, 
                crafts_produced = ?, 
                latitude = ?, 
                longitude = ?, 
                image_url = ?, 
                status = ?
             WHERE id = ?`,
            [
                name, 
                contact_number || null, 
                barangay || null, 
                address || null, 
                store_name || null, 
                crafts_produced || null, 
                latitude || null, 
                longitude || null, 
                image_url || null, 
                status || 'approved', 
                id
            ]
        );
        
        await logActivity(req, 'update', 'seller', id, { name });
        res.json({ message: 'Seller updated successfully', latitude, longitude });
    } catch (error) {
        console.error('Update seller error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/admin/sellers/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    try {
        const [rows] = await db.query('SELECT name FROM sellers WHERE id = ?', [id]);
        const name = rows[0]?.name || 'Unknown';

        const [craftsToDelete] = await db.query('SELECT id FROM crafts WHERE seller_name = ?', [name]);
        
        for (let craft of craftsToDelete) {
            await db.query('DELETE FROM reviews WHERE craft_id = ?', [craft.id]);
            await db.query('DELETE FROM craft_gallery WHERE craft_id = ?', [craft.id]);
        }
        
        await db.query('DELETE FROM crafts WHERE seller_name = ?', [name]);
        await db.query('DELETE FROM sellers WHERE id = ?', [id]);
        
        await logActivity(req, 'delete', 'seller', id, { name });
        res.json({ message: 'Seller and their associated crafts deleted successfully' });
    } catch (error) {
        console.error('Delete seller error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/stores', async (req, res) => {
    try {
        const [sellers] = await db.query(`
            SELECT 
                id,
                name AS store_name,
                address,
                barangay,
                contact_number,
                latitude,
                longitude,
                crafts_produced,
                image_url,
                name AS seller_name
            FROM sellers
            WHERE latitude IS NOT NULL 
              AND longitude IS NOT NULL
              AND latitude <> '' 
              AND longitude <> ''
              AND (status = 'approved' OR status IS NULL)
            ORDER BY name ASC
        `);
        res.json(sellers);
    } catch (error) {
        console.error('GET /api/stores error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ============ REVIEWS ============
app.get('/api/reviews', async (req, res) => {
    try {
        const [reviews] = await db.query(`
            SELECT r.*, c.title as craft_title
            FROM reviews r 
            LEFT JOIN crafts c ON r.craft_id = c.id
            WHERE r.status IS NULL OR r.status = 'approved'
            ORDER BY r.created_at DESC
        `);
        const [stats] = await db.query(
            'SELECT AVG(rating) as avg, COUNT(*) as total FROM reviews WHERE status IS NULL OR status = "approved"'
        );
        res.json({
            reviews,
            stats: { average_rating: stats[0].avg || 0, total_reviews: stats[0].total || 0 }
        });
    } catch (error) {
        console.error('GET /reviews error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/reviews/craft/:craft_id', async (req, res) => {
    const { craft_id } = req.params;
    try {
        const [reviews] = await db.query(
            'SELECT * FROM reviews WHERE craft_id = ? AND (status IS NULL OR status = "approved") ORDER BY created_at DESC',
            [craft_id]
        );
        res.json(reviews);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/reviews', upload.fields([{ name: 'review_image', maxCount: 1 }, { name: 'review_video', maxCount: 1 }]), async (req, res) => {
    const { craft_id, reviewer_name, rating, comment } = req.body;

    if (!reviewer_name) return res.status(400).json({ error: 'reviewer_name is required' });
    if (!rating) return res.status(400).json({ error: 'rating is required' });
    if (!comment) return res.status(400).json({ error: 'comment is required' });
    if (rating < 1 || rating > 5) return res.status(400).json({ error: 'Rating must be between 1 and 5' });

    let review_image = null;
    let review_video = null;

    if (req.files && req.files['review_image']) {
        review_image = `/uploads/${req.files['review_image'][0].filename}`;
    }
    if (req.files && req.files['review_video']) {
        review_video = `/uploads/${req.files['review_video'][0].filename}`;
    }

    try {
        const [result] = await db.query(
            `INSERT INTO reviews (craft_id, reviewer_name, rating, comment, review_image, review_video, status) 
             VALUES (?, ?, ?, ?, ?, ?, "approved")`,
            [craft_id || null, reviewer_name, rating, comment, review_image, review_video]
        );
        res.json({ id: result.insertId, message: 'Review added successfully' });
    } catch (error) {
        console.error('Review error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/admin/reviews/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    try {
        await db.query('DELETE FROM reviews WHERE id = ?', [id]);
        await logActivity(req, 'delete', 'review', id, null);
        res.json({ message: 'Review deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/admin/reviews', authenticateToken, async (req, res) => {
    try {
        await db.query('DELETE FROM reviews');
        await logActivity(req, 'delete_all', 'review', null, null);
        res.json({ message: 'All reviews deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/reviews/:id/status', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    if (!['approved', 'pending', 'hidden'].includes(status)) {
        return res.status(400).json({ error: 'Invalid status. Must be: approved, pending, or hidden' });
    }

    try {
        await db.query('UPDATE reviews SET status = ? WHERE id = ?', [status, id]);
        await logActivity(req, 'update_status', 'review', id, { status });
        res.json({ message: 'Review status updated', status });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/reviews/:id/reply', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const { admin_reply } = req.body;

    try {
        await db.query('UPDATE reviews SET admin_reply = ? WHERE id = ?', [admin_reply || null, id]);
        await logActivity(req, 'reply', 'review', id, null);
        res.json({ message: 'Reply saved' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/reviews/:id/feature', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const { is_featured } = req.body;

    try {
        await db.query('UPDATE reviews SET is_featured = ? WHERE id = ?', [is_featured ? 1 : 0, id]);
        await logActivity(req, is_featured ? 'feature' : 'unfeature', 'review', id, null);
        res.json({ message: is_featured ? 'Review featured' : 'Review unfeatured' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/admin/reviews', authenticateToken, async (req, res) => {
    try {
        const { status } = req.query;
        let query = `
            SELECT r.*, c.title as craft_title
            FROM reviews r 
            LEFT JOIN crafts c ON r.craft_id = c.id
        `;
        const params = [];
        if (status && status !== 'all') {
            query += ' WHERE r.status = ?';
            params.push(status);
        }
        query += ' ORDER BY r.created_at DESC';

        const [reviews] = await db.query(query, params);
        res.json({ reviews });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============ REPORTED CONTENT (FLAGS) ============
app.get('/api/admin/reports', authenticateToken, async (req, res) => {
    try {
        const [reports] = await db.query(`
            SELECT rp.*, c.title as craft_title, c.main_image as craft_image
            FROM reports rp
            LEFT JOIN crafts c ON rp.craft_id = c.id
            ORDER BY 
                CASE rp.status 
                    WHEN 'pending' THEN 1
                    WHEN 'reviewed' THEN 2
                    WHEN 'action_taken' THEN 3
                    WHEN 'dismissed' THEN 4
                    ELSE 5
                END,
                rp.created_at DESC
        `);
        const [counts] = await db.query(`
            SELECT 
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
                SUM(CASE WHEN status = 'reviewed' THEN 1 ELSE 0 END) as reviewed,
                SUM(CASE WHEN status = 'action_taken' THEN 1 ELSE 0 END) as action_taken,
                SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) as dismissed,
                COUNT(*) as total
            FROM reports
        `);
        res.json({ reports, counts: counts[0] });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/reports/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const { status, admin_notes } = req.body;

    const validStatuses = ['pending', 'reviewed', 'dismissed', 'action_taken'];
    if (status && !validStatuses.includes(status)) {
        return res.status(400).json({ error: 'Invalid status' });
    }

    try {
        const updates = [];
        const params = [];
        if (status) { updates.push('status = ?'); params.push(status); }
        if (admin_notes !== undefined) { updates.push('admin_notes = ?'); params.push(admin_notes || null); }
        if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });

        params.push(id);
        await db.query(`UPDATE reports SET ${updates.join(', ')} WHERE id = ?`, params);
        await logActivity(req, 'update', 'report', id, { status });
        res.json({ message: 'Report updated' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/admin/reports/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    try {
        await db.query('DELETE FROM reports WHERE id = ?', [id]);
        await logActivity(req, 'delete', 'report', id, null);
        res.json({ message: 'Report deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============ STATS ============
app.get('/api/admin/stats', authenticateToken, async (req, res) => {
    try {
        const [craftCount] = await db.query('SELECT COUNT(*) as count FROM crafts');
        const [reviewCount] = await db.query('SELECT COUNT(*) as count FROM reviews');
        const [avgRating] = await db.query('SELECT COALESCE(AVG(rating), 0) as avg FROM reviews');
        const [materialCount] = await db.query('SELECT COUNT(*) as count FROM materials');
        const [sellerCount] = await db.query('SELECT COUNT(*) as count FROM sellers');
        const [reportCount] = await db.query('SELECT COUNT(*) as count FROM reports WHERE status = "pending"');
        const [totalViews] = await db.query('SELECT COALESCE(SUM(views), 0) as total FROM crafts');

        res.json({
            total_crafts: parseInt(craftCount[0].count) || 0,
            total_reviews: parseInt(reviewCount[0].count) || 0,
            total_materials: parseInt(materialCount[0].count) || 0,
            total_sellers: parseInt(sellerCount[0].count) || 0,
            average_rating: parseFloat(avgRating[0].avg) || 0,
            pending_reports: parseInt(reportCount[0].count) || 0,
            total_views: parseInt(totalViews[0].total) || 0
        });
    } catch (error) {
        console.error('Stats error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/reports', async (req, res) => {
    const { craft_id, reporter_name, reporter_email, reason, description } = req.body;

    if (!reporter_name) return res.status(400).json({ error: 'Your name is required' });
    if (!reason) return res.status(400).json({ error: 'Reason is required' });

    try {
        const [result] = await db.query(
            `INSERT INTO reports (craft_id, reporter_name, reporter_email, reason, description, status) 
             VALUES (?, ?, ?, ?, ?, 'pending')`,
            [craft_id || null, reporter_name, reporter_email || null, reason, description || null]
        );

        res.json({
            id: result.insertId,
            message: 'Report submitted successfully'
        });
    } catch (error) {
        console.error('Report submission error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/admin/activity', authenticateToken, async (req, res) => {
  try {
    const [results] = await db.query(
      `SELECT 
         a.*, 
         COALESCE(u.username, a.username, 'System') as display_name 
       FROM activity_log a 
       LEFT JOIN users u ON a.user_id = u.id 
       ORDER BY a.created_at DESC 
       LIMIT 100`
    );
    
    res.json({ activities: results });
  } catch (error) {
    console.error('Activity log fetch error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============ ARTISAN AUTH & ROUTES ============
const verifyArtisan = (req, res, next) => {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  
  jwt.verify(token, 'YOUR_SECRET_KEY', (err, decoded) => {
    if (err) return res.status(403).json({ error: 'Invalid token' });
    req.user = decoded;
    next();
  });
};

app.post('/api/artisan/register', async (req, res) => {
  const { name, email, password, contact_number, address, mayor_permit } = req.body;

  try {
    const [userCheck] = await db.query('SELECT * FROM users WHERE email = ?', [email]);
    if (userCheck.length > 0) {
      return res.status(400).json({ error: 'Email is already registered.' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const [userResult] = await db.query(
      `INSERT INTO users (username, email, password_hash, role, status) 
       VALUES (?, ?, ?, 'artisan', 'pending')`,
      [email, email, hashedPassword] 
    );
    const userId = userResult.insertId;
   
    await db.query(
      `INSERT INTO sellers (user_id, name, contact_number, address, store_name, mayor_permit, status) 
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      [userId, name, contact_number, address, address, mayor_permit] 
    );

    res.status(201).json({ message: 'Application submitted. Pending admin approval.' });

  } catch (error) {
    console.error("🚨 REGISTRATION DB ERROR:", error.message); 
    res.status(500).json({ error: 'Server error during registration.' });
  }
});

app.post('/api/artisan/login', async (req, res) => {
  const { email, password } = req.body;

  try {
    const [results] = await db.query('SELECT * FROM users WHERE (email = ? OR username = ?) AND role = ?', [email, email, 'artisan']);
    
    if (results.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const user = results[0];

    if (user.status === 'pending') {
      return res.status(403).json({ error: 'Your account is still pending Admin approval.' });
    }
    
    const validPassword = await bcrypt.compare(password, user.password_hash); 
    
    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const token = jwt.sign({ id: user.id, role: user.role }, 'YOUR_SECRET_KEY', { expiresIn: '1d' });

    const [sellerResult] = await db.query('SELECT name FROM sellers WHERE user_id = ?', [user.id]);

    res.json({ 
      token: token, 
      name: sellerResult.length > 0 ? sellerResult[0].name : 'Artisan'
    });

  } catch (error) {
    console.error("🚨 LOGIN DB ERROR:", error.message);
    res.status(500).json({ error: 'Server error during login.' });
  }
});

// ============ ARTISAN CRAFTS ============
app.get('/api/artisan/my-crafts', verifyArtisan, async (req, res) => {
  try {
    const userId = req.user.id; 
    const [crafts] = await db.query('SELECT * FROM crafts WHERE user_id = ? ORDER BY id DESC', [userId]);
    res.json(crafts);
  } catch (error) {
    console.error("🚨 CRAFTS DB ERROR:", error.message);
    res.status(500).json({ error: 'Server error fetching crafts' });
  }
});

app.post('/api/artisan/crafts', verifyArtisan, async (req, res) => {
  const { 
    title, price_min, price_max, description, main_image,
    cultural_note, difficulty, time_to_make, video_url, size, materials_needed, steps
  } = req.body;
  
  const userId = req.user.id;

  try {
    const matsJson = JSON.stringify(materials_needed || []);
    const stepsJson = JSON.stringify(steps || []);

    await db.query(
      `INSERT INTO crafts 
      (user_id, title, price_min, price_max, description, main_image, cultural_note, difficulty, time_to_make, video_url, size, materials_needed, steps, status) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published')`,
      [userId, title, price_min, price_max, description, main_image, cultural_note, difficulty, time_to_make, video_url, size, matsJson, stepsJson]
    );

    res.status(201).json({ message: 'Craft added successfully' });
  } catch (error) {
    console.error("🚨 ADD CRAFT DB ERROR:", error.message);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/artisan/crafts/:id', verifyArtisan, async (req, res) => {
  try {
    const [crafts] = await db.query('SELECT * FROM crafts WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (crafts.length === 0) return res.status(404).json({ error: 'Craft not found' });
    res.json(crafts[0]);
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/artisan/crafts/:id', verifyArtisan, async (req, res) => {
  const { title, price_min, price_max, description, main_image, cultural_note, difficulty, time_to_make, video_url, size, materials_needed, steps } = req.body;
  const userId = req.user.id;
  const craftId = req.params.id;

  try {
    const matsJson = JSON.stringify(materials_needed || []);
    const stepsJson = JSON.stringify(steps || []);

    let updateQuery = `UPDATE crafts SET title=?, price_min=?, price_max=?, description=?, cultural_note=?, difficulty=?, time_to_make=?, video_url=?, size=?, materials_needed=?, steps=?`;
    let queryParams = [title, price_min, price_max, description, cultural_note, difficulty, time_to_make, video_url, size, matsJson, stepsJson];

    if (main_image) {
      updateQuery += `, main_image=?`;
      queryParams.push(main_image);
    }

    updateQuery += ` WHERE id=? AND user_id=?`;
    queryParams.push(craftId, userId);

    await db.query(updateQuery, queryParams);
    res.json({ message: 'Craft updated successfully' });
  } catch (error) {
    console.error("🚨 UPDATE CRAFT ERROR:", error.message);
    res.status(500).json({ error: 'Server error updating craft' });
  }
});

app.delete('/api/artisan/crafts/:id', verifyArtisan, async (req, res) => {
  try {
    await db.query('DELETE FROM crafts WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    res.json({ message: 'Craft deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Server error deleting craft' });
  }
});

// ============ ARTISAN PROFILE ============
app.get('/api/artisan/profile', verifyArtisan, async (req, res) => {
  try {
    const [sellers] = await db.query('SELECT store_name, contact_number, address, image_url FROM sellers WHERE user_id = ?', [req.user.id]);
    if (sellers.length === 0) return res.status(404).json({ error: 'Seller profile not found' });
    res.json(sellers[0]);
  } catch (error) {
    console.error("🚨 GET PROFILE DB ERROR:", error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/artisan/profile', verifyArtisan, async (req, res) => {
  const { store_name, contact_number, address, image_url } = req.body;
  
  try {
    let query = 'UPDATE sellers SET store_name=?, contact_number=?, address=?';
    let params = [store_name, contact_number, address];

    if (image_url) {
      query += ', image_url=?';
      params.push(image_url);
    }

    query += ' WHERE user_id=?';
    params.push(req.user.id);

    await db.query(query, params);
    res.json({ message: 'Profile updated successfully' });
    
  } catch (error) {
    console.error("🚨 PROFILE UPDATE DB ERROR:", error.message);
    res.status(500).json({ error: error.message }); 
  }
});

app.put('/api/artisan/password', verifyArtisan, async (req, res) => {
  const { newPassword } = req.body;
  
  try {
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);
    
    await db.query('UPDATE users SET password_hash = ? WHERE id = ?', [hashedPassword, req.user.id]);
    
    res.json({ message: 'Password updated successfully' });
  } catch (error) {
    console.error("🚨 PASSWORD UPDATE DB ERROR:", error.message);
    res.status(500).json({ error: 'Server error during password update' });
  }
});

// ============ TEST & START ============
app.get('/api/test', (req, res) => {
    res.json({
        status: 'connected',
        database: 'carles_handicraft_system',
        message: 'API is working!',
        port: PORT,
        phase: 'Phase 8 — Artisan Profiles'
    });
});

app.listen(PORT, () => {
    console.log(`\n✅ Server running on http://localhost:${PORT}`);
    console.log(`📡 Test API: http://localhost:${PORT}/api/test`);
    console.log(`🎯 Phase 8 backend loaded\n`);
});