/*!
    ImageBox.js
    Copyright (c) 2016 Jan Novak <novakj4@gmail.com> and Benedikt Bitterli <benedikt.bitterli@gmail.com>
    Released under the MIT license

    Permission is hereby granted, free of charge, to any person obtaining a copy of this
    software and associated documentation files (the "Software"), to deal in the Software
    without restriction, including without limitation the rights to use, copy, modify,
    merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
    permit persons to whom the Software is furnished to do so, subject to the following
    conditions:

    The above copyright notice and this permission notice shall be included in all copies
    or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
    INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
    PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
    HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
    OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
    SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

    The wheelzoom class is based on code written by Jack Moore.
    The original source code is released under the MIT license
    and can be found at http://www.jacklmoore.com/wheelzoom.

    ImageBox.js  (version con teselas / niveles de detalle, basada en OpenSeadragon)

    Sustituye al ImageBox.js original (Jan Novak, Benedikt Bitterli, MIT) manteniendo
    su interfaz:  new ImageBox(parent, data['imageBoxes'])

    En lugar de cargar cada PNG completo, se descargan solo las teselas que se ven en
    pantalla, al nivel de la piramide que corresponde al zoom actual. Las teselas las
    genera tools/make_tiles.py, que anade a cada elemento de data.js un campo "tiles".
    Si un elemento no tiene "tiles", se cae a cargar el fichero "image" completo.

    Requiere utils/openseadragon.min.js (BSD-3) cargado antes que este fichero.
    Released under the MIT license.
*/

var imageBoxSettings = {
    zoom: 0.1,              // factor de zoom por paso de rueda (10 %)
    width: 1152,            // ancho del visor en px
    height: 720,            // alto maximo del visor en px
    insetScale: 2,          // aumento de los recuadros inferiores (insets)
    maxZoomPixelRatio: 32,  // maximo zoom: 32 pixeles de pantalla por pixel de imagen
    maxTileCache: 300,      // teselas decodificadas que OpenSeadragon mantiene en memoria
    maxInsetTiles: 128,     // teselas que mantiene la cache de los insets
    swapTimeout: 3000       // ms maximos esperando a que cargue la imagen antes de cambiarla
};

// Nivel maximo de una piramide Deep Zoom (sin errores de coma flotante).
function imageBoxMaxLevel(w, h) {
    var m = Math.max(w, h), l = 0;
    while (Math.pow(2, l) < m) l++;
    return l;
}

/* ------------------------------------------------------------------------- */
/* Cache LRU de imagenes (teselas) usada para dibujar los insets              */
/* ------------------------------------------------------------------------- */
var ImageBoxTileCache = function(limit, onLoad) {
    this.limit = limit;
    this.onLoad = onLoad;
    this.map = new Map();
};

ImageBoxTileCache.prototype.get = function(url) {
    var self = this;
    var e = this.map.get(url);
    if (e) {
        this.map.delete(url);   // refresca el orden LRU
        this.map.set(url, e);
        return e;
    }
    e = { img: new Image(), ok: false, failed: false };
    e.img.onload = function() { e.ok = true; self.onLoad(); };
    e.img.onerror = function() { e.failed = true; };
    e.img.src = url;
    this.map.set(url, e);
    if (this.map.size > this.limit) {
        this.map.delete(this.map.keys().next().value);
    }
    return e;
};

/* ------------------------------------------------------------------------- */
/* ImageBox                                                                   */
/* ------------------------------------------------------------------------- */
var ImageBox = function(parent, config) {
    var self = this;

    if (typeof OpenSeadragon === 'undefined') {
        var msg = document.createElement('div');
        msg.className = "help";
        msg.appendChild(document.createTextNode("ImageBox: falta utils/openseadragon.min.js"));
        parent.appendChild(msg);
        return;
    }

    this.tree = [];
    this.selection = [];
    this.leaves = [];
    this.activeLeaf = null;
    this.shownLeaf = null;
    this.swapStart = 0;
    this.swapTimer = null;
    this.mouse = null;
    this.smooth = true;
    this.insetFrame = 0;
    this.tileCache = new ImageBoxTileCache(imageBoxSettings.maxInsetTiles,
                                           function() { self.scheduleInsets(); });

    var box = document.createElement('div');
    box.className = "image-box";
    this.tabsEl = document.createElement('div');
    this.viewerEl = document.createElement('div');
    this.insetsEl = document.createElement('div');
    box.appendChild(this.tabsEl);
    box.appendChild(this.viewerEl);
    box.appendChild(this.insetsEl);

    this.buildTree(config, 0, this.tree, this.tabsEl);

    for (var i = 0; i < this.selection.length; ++i) {
        this.selection[i] = 0;
    }

    parent.appendChild(box);
    this.createViewer();
    this.showContent(0, 0);

    document.addEventListener("keypress", function(event) { self.keyPressHandler(event); });
};

/* ---- construccion de pestañas e insets ----------------------------------- */

ImageBox.prototype.buildTree = function(config, level, nodeList, parent) {
    var self = this;

    var selectorGroup = document.createElement('div');
    selectorGroup.className = "selector-group";
    parent.appendChild(selectorGroup);

    var group = { leaves: [], table: null };
    var dpr = window.devicePixelRatio || 1;

    for (var i = 0; i < config.length; i++) {
        var selector = document.createElement('div');
        selector.className = "selector selector-primary";
        selector.addEventListener("click", function(l, idx, event) {
            this.showContent(l, idx);
        }.bind(this, level, i));
        selectorGroup.appendChild(selector);

        var node = { children: [], selector: selector, content: null, leaf: null };

        if (typeof(config[i].elements) !== 'undefined') {
            // Nivel intermedio (categoria): contiene otra fila de pestañas
            node.content = document.createElement('div');
            this.buildTree(config[i].elements, level + 1, node.children, node.content);
            selector.appendChild(document.createTextNode(config[i].title));
            node.content.style.display = 'none';
            parent.appendChild(node.content);
        } else {
            // Hoja: una imagen
            var key = '';
            if (i < 9)
                key = (i + 1) + ": ";
            else if (i == 9)
                key = "0: ";
            selector.appendChild(document.createTextNode(key + config[i].title));
            this.selection.length = Math.max(this.selection.length, level + 1);

            var leaf = {
                title: config[i].title,
                version: config[i].version,
                image: config[i].image,
                tiles: config[i].tiles || null,
                group: group,
                item: null,
                pending: false,
                geo: null,
                inset: null
            };
            var t = leaf.tiles;
            if (t) {
                leaf.geo = {
                    W: t.width, H: t.height, T: t.tileSize,
                    maxLevel: imageBoxMaxLevel(t.width, t.height),
                    base: t.url, ext: t.format || 'png'
                };
            }
            node.leaf = leaf;
            group.leaves.push(leaf);
            this.leaves.push(leaf);
        }
        nodeList.push(node);
    }

    // Tabla de insets del grupo de hojas
    if (group.leaves.length > 0) {
        var n = group.leaves.length;
        var size = Math.max(32, Math.floor(Math.min(256, imageBoxSettings.width / n - 4)));

        var table = document.createElement('table');
        table.className = "insets";
        table.width = imageBoxSettings.width;
        var tr = document.createElement('tr');
        tr.className = "insets";
        table.appendChild(tr);

        for (var j = 0; j < n; ++j) {
            var lf = group.leaves[j];
            var canvas = document.createElement('canvas');
            canvas.className = "inset";
            canvas.width = Math.round(size * dpr);
            canvas.height = Math.round(size * dpr);
            canvas.style.width = size + "px";
            canvas.style.height = size + "px";
            canvas.style.backgroundColor = "#222";
            canvas.style.verticalAlign = "bottom";
            lf.inset = canvas;

            var td = document.createElement('td');
            td.className = "insets";
            td.style.width = (imageBoxSettings.width / n) + "px";
            var title = document.createElement('div');
            title.appendChild(document.createTextNode(
                (lf.version && lf.version != '-') ? lf.title + '_' + lf.version : lf.title));
            td.appendChild(title);
            td.appendChild(canvas);
            tr.appendChild(td);
        }
        table.style.display = 'none';
        group.table = table;
        this.insetsEl.appendChild(table);
    }
};

/* ---- visor OpenSeadragon -------------------------------------------------- */

ImageBox.prototype.createViewer = function() {
    var self = this;
    var S = imageBoxSettings;

    // Alto del visor: como el original, min(720, ancho * alto/ancho de la imagen)
    var height = S.height;
    for (var i = 0; i < this.leaves.length; ++i) {
        if (this.leaves[i].geo) {
            var g = this.leaves[i].geo;
            height = Math.min(S.height, Math.round(S.width * g.H / g.W));
            break;
        }
    }
    var el = this.viewerEl;
    el.style.width = S.width + "px";
    el.style.maxWidth = "100%";
    el.style.height = height + "px";
    el.style.backgroundColor = "#222";
    el.style.position = "relative";
    el.style.overflow = "hidden";
    this.mouse = { x: S.width / 2, y: height / 2 };

    this.viewer = OpenSeadragon({
        element: el,
        prefixUrl: "",
        drawer: "canvas",                 // el drawer 2D funciona tambien con file://
        showNavigationControl: false,
        showNavigator: false,
        showFullPageControl: false,
        showHomeControl: false,
        showZoomControl: false,
        zoomPerScroll: 1 + S.zoom,
        animationTime: 0.25,
        springStiffness: 12,
        blendTime: 0,                     // cambios instantaneos, importantes para comparar
        maxZoomPixelRatio: S.maxZoomPixelRatio,
        smoothTileEdgesMinZoom: Infinity, // sin composicion alternativa: respeta el pixelado
        minZoomImageRatio: 0.9,
        visibilityRatio: 0.2,
        constrainDuringPan: false,
        homeFillsViewer: false,
        maxImageCacheCount: S.maxTileCache,
        imageLoaderLimit: 6,
        timeout: 120000,
        gestureSettingsMouse: {
            clickToZoom: false, dblClickToZoom: false, scrollToZoom: true,
            dragToPan: true, flickEnabled: false
        },
        gestureSettingsTouch: { dblClickToZoom: false, flickEnabled: false }
    });

    var v = this.viewer;
    v.addHandler('animation', function() { self.updateSmoothing(); self.scheduleInsets(); });
    v.addHandler('animation-finish', function() { self.updateSmoothing(); self.scheduleInsets(); });
    v.addHandler('fully-loaded-change', function() { self.applyVisibility(); });
    v.addHandler('canvas-double-click', function() { v.viewport.goHome(); });
    v.addHandler('resize', function() { self.scheduleInsets(); });

    el.addEventListener('mousemove', function(event) {
        var r = el.getBoundingClientRect();
        self.mouse = { x: event.clientX - r.left, y: event.clientY - r.top };
        self.scheduleInsets();
    });
};

ImageBox.prototype.tileSourceFor = function(leaf) {
    if (leaf.geo) {
        var g = leaf.geo;
        return {
            width: g.W, height: g.H,
            tileSize: g.T, tileOverlap: 0,
            minLevel: 0, maxLevel: g.maxLevel,
            // Las teselas son opacas: evita el canvas intermedio ("sketch") de OpenSeadragon,
            // que es mas lento y no respeta el modo pixelado
            hasTransparency: function() { return false; },
            getTileUrl: function(level, x, y) {
                return g.base + level + '/' + x + '_' + y + '.' + g.ext;
            }
        };
    }
    // Sin teselas: imagen completa (comportamiento antiguo, lento con imagenes enormes)
    return { type: 'image', url: leaf.image, buildPyramid: false };
};

ImageBox.prototype.ensureItem = function(leaf, preload) {
    var self = this;
    if (leaf.item || leaf.pending) return;
    leaf.pending = true;
    this.viewer.addTiledImage({
        tileSource: this.tileSourceFor(leaf),
        x: 0, y: 0, width: 1,        // todas las imagenes ocupan el mismo espacio
        opacity: 0,
        preload: preload,
        success: function(event) {
            leaf.item = event.item;
            leaf.pending = false;
            self.applyVisibility();
        },
        error: function(event) {
            leaf.pending = false;
            console.error("ImageBox: no se pudo cargar", leaf.title, event && event.message);
        }
    });
};

// Decide que imagen se ve y cuales se precargan (las del grupo activo, para poder
// alternar al instante con las teclas; las demas no consumen red ni memoria).
ImageBox.prototype.applyVisibility = function() {
    var active = this.activeLeaf;
    if (!active) return;

    var ready = !!(active.item && active.item.getFullyLoaded());
    if (!ready && Date.now() - this.swapStart > imageBoxSettings.swapTimeout) ready = true;
    if (ready && active.item) this.shownLeaf = active;

    var world = this.viewer.world;
    for (var i = 0; i < this.leaves.length; ++i) {
        var leaf = this.leaves[i];
        if (!leaf.item) continue;
        var show = (leaf === active) || (!ready && leaf === this.shownLeaf);
        leaf.item.setPreload(leaf.group === active.group);
        leaf.item.setOpacity(show ? 1 : 0);
    }
    // La activa va por encima de la anterior, que se ve debajo mientras carga
    if (active.item) {
        var top = world.getItemCount() - 1;
        if (world.getIndexOfItem(active.item) !== top) world.setItemIndex(active.item, top);
    }
    this.updateSmoothing();
    this.scheduleInsets();
};

// Pixeles nitidos al ampliar (>= 1 px de pantalla por px de imagen), suavizado al reducir.
ImageBox.prototype.updateSmoothing = function() {
    var leaf = this.activeLeaf;
    if (!leaf || !this.viewer.world.getItemCount()) return;
    var W = this.leafWidth(leaf);
    if (!W) return;
    var vp = this.viewer.viewport;
    var ratio = vp.getContainerSize().x * vp.getZoom(true) / W;
    var smooth = ratio < 1;
    if (smooth !== this.smooth) {
        this.smooth = smooth;
        this.viewer.drawer.setImageSmoothingEnabled(smooth);
        this.viewer.forceRedraw();
    }
};

ImageBox.prototype.leafWidth = function(leaf) {
    if (leaf.geo) return leaf.geo.W;
    if (leaf.item) return leaf.item.getContentSize().x;
    return 0;
};

/* ---- seleccion ------------------------------------------------------------ */

ImageBox.prototype.showContent = function(level, idx) {
    this.selection[level] = Math.max(0, idx);

    // Recorre el arbol marcando la ruta activa
    var activeLeaf = null;
    var self = this;
    function walk(nodes, lvl, onPath) {
        var sel = self.selection[lvl];
        if (onPath && sel >= nodes.length) {
            sel = self.selection[lvl] = nodes.length - 1;
        }
        for (var i = 0; i < nodes.length; ++i) {
            var node = nodes[i];
            var on = onPath && i === sel;
            node.selector.className = 'selector selector-primary' + (on ? ' active' : '');
            if (node.content) node.content.style.display = on ? 'block' : 'none';
            if (node.children.length > 0) walk(node.children, lvl + 1, on);
            if (on && node.leaf) activeLeaf = node.leaf;
        }
    }
    walk(this.tree, 0, true);

    if (activeLeaf) this.activate(activeLeaf);
};

ImageBox.prototype.activate = function(leaf) {
    var self = this;
    var changed = this.activeLeaf !== leaf;
    this.activeLeaf = leaf;
    if (changed) this.swapStart = Date.now();

    // Tabla de insets del grupo activo
    for (var i = 0; i < this.leaves.length; ++i) {
        var g = this.leaves[i].group;
        if (g.table) g.table.style.display = (g === leaf.group) ? '' : 'none';
    }

    // La imagen activa se pide primero y despues sus hermanas (precarga)
    this.ensureItem(leaf, true);
    for (var j = 0; j < leaf.group.leaves.length; ++j) {
        this.ensureItem(leaf.group.leaves[j], true);
    }
    this.applyVisibility();

    clearTimeout(this.swapTimer);
    this.swapTimer = setTimeout(function() { self.applyVisibility(); },
                                imageBoxSettings.swapTimeout + 50);
};

ImageBox.prototype.keyPressHandler = function(event) {
    var code = parseInt(event.charCode);
    if (code < "0".charCodeAt(0) || code > "9".charCodeAt(0) || !this.activeLeaf) return;
    var idx = (code == "0".charCodeAt(0)) ? 9 : code - "1".charCodeAt(0);
    if (idx >= this.activeLeaf.group.leaves.length) return;
    this.showContent(this.selection.length - 1, idx);
};

/* ---- insets (recuadros de detalle a 2x bajo el visor) ----------------------- */

ImageBox.prototype.scheduleInsets = function() {
    var self = this;
    if (this.insetFrame) return;
    this.insetFrame = requestAnimationFrame(function() {
        self.insetFrame = 0;
        self.drawInsets();
    });
};

ImageBox.prototype.drawInsets = function() {
    var leaf = this.activeLeaf;
    if (!leaf || !this.mouse || !this.viewer.world.getItemCount()) return;

    // Posicion del raton en coordenadas del visor: todas las imagenes miden 1 de ancho
    var p = this.viewer.viewport.pointFromPixel(
        new OpenSeadragon.Point(this.mouse.x, this.mouse.y), true);
    var leaves = leaf.group.leaves;
    for (var i = 0; i < leaves.length; ++i) {
        var W = this.leafWidth(leaves[i]);
        this.drawInset(leaves[i], p.x * W, p.y * W);
    }
};

// Geometria nativa de una hoja para leer teselas del nivel de maxima resolucion
ImageBox.prototype.geometry = function(leaf) {
    var self = this;
    if (leaf.geo) {
        var g = leaf.geo;
        return {
            W: g.W, H: g.H, T: g.T,
            tile: function(c, r) {
                return self.tileCache.get(g.base + g.maxLevel + '/' + c + '_' + r + '.' + g.ext);
            }
        };
    }
    var e = this.tileCache.get(leaf.image);
    if (!e.ok) return null;
    var W = e.img.naturalWidth, H = e.img.naturalHeight;
    return { W: W, H: H, T: Math.max(W, H), tile: function() { return e; } };
};

ImageBox.prototype.drawInset = function(leaf, px, py) {
    var canvas = leaf.inset;
    var ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#222';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    var geo = this.geometry(leaf);
    if (!geo) return;

    var dpr = canvas.width / parseFloat(canvas.style.width);
    var s = imageBoxSettings.insetScale * dpr;       // pixeles de canvas por pixel de imagen
    var srcW = canvas.width / s, srcH = canvas.height / s;
    var x0 = Math.round(px - srcW / 2), y0 = Math.round(py - srcH / 2);
    var x1 = Math.min(Math.ceil(x0 + srcW), geo.W), y1 = Math.min(Math.ceil(y0 + srcH), geo.H);
    var xs = Math.max(x0, 0), ys = Math.max(y0, 0);
    if (xs >= x1 || ys >= y1) return;

    var T = geo.T;
    for (var r = Math.floor(ys / T); r <= Math.floor((y1 - 1) / T); ++r) {
        for (var c = Math.floor(xs / T); c <= Math.floor((x1 - 1) / T); ++c) {
            var e = geo.tile(c, r);
            if (!e.ok) continue;
            var tx = c * T, ty = r * T;
            var sx = Math.max(xs, tx), ex = Math.min(x1, tx + T);
            var sy = Math.max(ys, ty), ey = Math.min(y1, ty + T);
            var dx = Math.round((sx - x0) * s), dy = Math.round((sy - y0) * s);
            var dw = Math.round((ex - x0) * s) - dx, dh = Math.round((ey - y0) * s) - dy;
            ctx.drawImage(e.img, sx - tx, sy - ty, ex - sx, ey - sy, dx, dy, dw, dh);
        }
    }
};
