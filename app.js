// ===================================
// NEXUS CAMERA - Advanced Camera App
// ===================================

class NexusCamera {
    constructor() {
        // Elements
        this.video = document.getElementById('video');
        this.canvas = document.getElementById('canvas');
        this.effectCanvas = document.getElementById('effectCanvas');
        this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
        this.effectCtx = this.effectCanvas.getContext('2d');

        // State
        this.stream = null;
        this.currentMode = 'photo';
        this.currentFilter = 'none';
        this.currentCreativeMode = null;
        this.isRecording = false;
        this.mediaRecorder = null;
        this.recordedChunks = [];
        this.facingMode = 'user';
        this.timerSeconds = 0;

        // Settings
        this.settings = {
            photoQuality: 0.95,
            videoResolution: 1080,
            defaultTimer: 0,
            sound: true,
            metadata: true
        };

        // Manual controls
        this.controls = {
            brightness: 0,
            contrast: 100,
            saturation: 100,
            sharpness: 0,
            blur: 0,
            vignette: 0
        };

        // Pro Mode Controls (Samsung One UI 8)
        this.proControls = {
            iso: 400,
            shutterSpeed: 'auto',
            whiteBalance: 'auto',
            focus: 50
        };

        // iOS 18 Features
        this.photographicStyle = 'standard';
        this.exposure = 0;
        this.zoom = 1;
        this.digitalZoom = 1;
        this.teethWhitening = 0;
        this.faceLandmarker = null;
        this.lastFaceResult = null;
        this.lastLandmarkAt = 0;
        this.landmarkBusy = false;
        this.lastProcessingCost = 0;
        this.frameBudget = 1000 / 60;

        // Gallery
        this.gallery = JSON.parse(localStorage.getItem('nexusGallery')) || [];

        // Pro Mode Presets
        this.proPresets = JSON.parse(localStorage.getItem('nexusProPresets')) || [];

        // Animation frame
        this.animationFrame = null;

        // Particle system
        this.particles = [];

        // Performance optimization
        this.isMobile = window.innerWidth <= 768;
        this.frameSkip = this.isMobile ? 2 : 1; // Skip frames on mobile for better performance
        this.frameCount = 0;
        this.lastFrameTime = 0;

        // Available cameras
        this.cameras = [];
        this.currentCameraIndex = 0;

        this.init();
    }

    async init() {
        try {
            await this.enumerateCameras();
            await this.setupCamera();
            this.initFaceLandmarker(); // non-blocking: camera still works offline / without the model
            this.setupEventListeners();
            this.setupTouchSupport();
            this.startVideoProcessing();
            this.loadSettings();
            this.updateGallery();
            // Camera preview itself confirms readiness; avoid obstructing controls.
        } catch (error) {
            console.error('Initialization error:', error);
            this.showToast('Erreur d\'accès à la caméra', 'error');
        }
    }

    async enumerateCameras() {
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            this.cameras = devices.filter(device => device.kind === 'videoinput');
            console.log(`Found ${this.cameras.length} camera(s):`, this.cameras);
        } catch (error) {
            console.error('Error enumerating cameras:', error);
        }
    }

    async setupCamera() {
        // Adjust resolution based on device
        const isMobile = window.innerWidth <= 768;

        const constraints = {
            video: {
                // Prefer the native wide camera feed. Forcing a portrait stream on
                // iOS can select a pre-cropped feed that looks like a close-up.
                facingMode: { ideal: this.facingMode },
                width: { ideal: 1920 },
                height: { ideal: 1080 }
            },
            audio: this.currentMode === 'video'
        };

        this.stream = await navigator.mediaDevices.getUserMedia(constraints);
        this.video.srcObject = this.stream;

        // Wait for video to be ready
        await new Promise(resolve => {
            this.video.onloadedmetadata = () => {
                this.video.play();
                resolve();
            };
        });

        // Setup canvas sizes (reduce on mobile for better performance)
        const canvasScale = isMobile ? 0.75 : 1;
        const sourceRatio = this.video.videoWidth / this.video.videoHeight;
        const targetRatio = 9 / 16;
        const rawHeight = sourceRatio > targetRatio ? this.video.videoHeight : this.video.videoWidth / targetRatio;
        this.canvas.height = Math.floor(rawHeight * canvasScale);
        this.canvas.width = Math.floor(this.canvas.height * targetRatio);
        this.effectCanvas.width = this.canvas.width;
        this.effectCanvas.height = this.canvas.height;
        // Never carry a digital crop from one camera/session into the 1× preview.
        this.zoom = 1;
        this.digitalZoom = 1;

        // Apply mirror effect for front camera
        if (this.facingMode === 'user') {
            this.video.classList.add('mirrored');
        } else {
            this.video.classList.remove('mirrored');
        }
        await this.resetToNaturalFieldOfView();
    }

    sizeCaptureCanvases() {
        const scale = window.innerWidth <= 768 ? 0.75 : 1;
        const targetRatio = 9 / 16;
        const sourceRatio = this.video.videoWidth / this.video.videoHeight;
        const rawHeight = sourceRatio > targetRatio ? this.video.videoHeight : this.video.videoWidth / targetRatio;
        this.canvas.height = Math.floor(rawHeight * scale);
        this.canvas.width = Math.floor(this.canvas.height * targetRatio);
        this.effectCanvas.width = this.canvas.width;
        this.effectCanvas.height = this.canvas.height;
    }

    async resetToNaturalFieldOfView() {
        const track = this.stream?.getVideoTracks?.()[0];
        const capabilities = track?.getCapabilities?.() || {};
        this.zoom = 1;
        this.digitalZoom = 1;
        document.querySelectorAll('.zoom-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.zoom === '1'));
        // Safari/Chrome may expose 0.5× or another lower physical limit. Asking
        // for it here gives the 1× UI state the widest non-cropped image.
        if (capabilities.zoom) {
            try { await track.applyConstraints({ advanced: [{ zoom: capabilities.zoom.min }] }); } catch (_) { /* best effort */ }
        }
    }

    async initFaceLandmarker() {
        try {
            const vision = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14');
            const fileset = await vision.FilesetResolver.forVisionTasks(
                'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
            );
            this.faceLandmarker = await vision.FaceLandmarker.createFromOptions(fileset, {
                baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task' },
                runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: false
            });
        } catch (error) {
            console.warn('Teeth whitening model unavailable:', error);
        }
    }

    setupEventListeners() {
        requestAnimationFrame(() => { const tab=document.querySelector('.mode-tab.active'); if(tab){const dock=tab.parentElement; dock.scrollLeft+=tab.getBoundingClientRect().left-dock.getBoundingClientRect().left-(dock.clientWidth-tab.offsetWidth)/2;} });
        // Mode switching
        document.querySelectorAll('.mode-tab').forEach(tab => {
            tab.addEventListener('click', (e) => {
                document.querySelectorAll('.mode-tab').forEach(t => t.classList.remove('active'));
                e.currentTarget.classList.add('active');
                // Keep the selected mode reachable on narrow iPhone screens.
                const dock = e.currentTarget.parentElement; dock.scrollTo({left: dock.scrollLeft + e.currentTarget.getBoundingClientRect().left - dock.getBoundingClientRect().left - (dock.clientWidth-e.currentTarget.offsetWidth)/2, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
                this.currentMode = e.currentTarget.dataset.mode;

                // Show/hide Pro controls based on mode
                const mode = e.currentTarget.dataset.mode;
                if (mode === 'pro') {
                    document.getElementById('proControls')?.classList.remove('hidden');
                } else {
                    document.getElementById('proControls')?.classList.add('hidden');
                }
            });
        });

        // Capture button
        document.getElementById('captureBtn').addEventListener('click', () => this.handleCapture());

        // Filters
        document.querySelectorAll('.filter-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
                e.currentTarget.classList.add('active');
                this.currentFilter = e.currentTarget.dataset.filter;
            });
        });

        // Creative modes
        document.querySelectorAll('.mode-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const wasActive = e.currentTarget.classList.contains('active');
                document.querySelectorAll('.mode-btn').forEach(b => b.classList.remove('active'));

                if (wasActive) {
                    this.currentCreativeMode = null;
                } else {
                    e.currentTarget.classList.add('active');
                    this.currentCreativeMode = e.currentTarget.dataset.mode;
                }
            });
        });

        // Manual controls
        document.getElementById('brightnessSlider').addEventListener('input', (e) => {
            this.controls.brightness = parseInt(e.target.value);
        });
        document.getElementById('contrastSlider').addEventListener('input', (e) => {
            this.controls.contrast = parseInt(e.target.value);
        });
        document.getElementById('saturationSlider').addEventListener('input', (e) => {
            this.controls.saturation = parseInt(e.target.value);
        });
        document.getElementById('sharpnessSlider').addEventListener('input', (e) => {
            this.controls.sharpness = parseInt(e.target.value);
        });
        document.getElementById('blurSlider').addEventListener('input', (e) => {
            this.controls.blur = parseInt(e.target.value);
        });
        document.getElementById('vignetteSlider').addEventListener('input', (e) => {
            this.controls.vignette = parseInt(e.target.value);
        });
        document.getElementById('teethWhiteningSlider').addEventListener('input', (e) => {
            this.teethWhitening = parseInt(e.target.value, 10);
            document.getElementById('teethWhiteningValue').textContent = this.teethWhitening;
        });
        document.getElementById('resetTeethWhitening').addEventListener('click', () => {
            this.teethWhitening = 0;
            document.getElementById('teethWhiteningSlider').value = '0';
            document.getElementById('teethWhiteningValue').textContent = '0';
        });

        // Header buttons
        document.getElementById('galleryBtn').addEventListener('click', () => this.openGallery());
        document.getElementById('settingsBtn').addEventListener('click', () => this.openSettings());

        // Bottom controls
        document.getElementById('switchCameraBtn').addEventListener('click', () => this.switchCamera());
        document.getElementById('effectsBtn').addEventListener('click', () => this.toggleSidePanel());
        document.getElementById('gridBtn').addEventListener('click', () => this.toggleGrid());
        document.getElementById('histogramBtn').addEventListener('click', () => this.toggleHistogram());
        document.getElementById('flashBtn').addEventListener('click', () => this.toggleFlash());
        document.getElementById('timerBtn').addEventListener('click', () => this.cycleTimer());

        // Mobile top controls

        // Modals
        document.getElementById('closeGalleryBtn').addEventListener('click', () => this.closeGallery());
        document.getElementById('closeSettingsBtn').addEventListener('click', () => this.closeSettings());
        document.getElementById('closeViewerBtn').addEventListener('click', () => this.closeMediaViewer());
        document.getElementById('mediaViewer').addEventListener('click', (e) => {
            if (e.target.id === 'mediaViewer') this.closeMediaViewer();
        });
        document.getElementById('closePanelBtn').addEventListener('click', () => this.toggleSidePanel());

        // Click on modal background to close
        document.getElementById('galleryModal').addEventListener('click', (e) => {
            if (e.target.id === 'galleryModal') this.closeGallery();
        });
        document.getElementById('settingsModal').addEventListener('click', (e) => {
            if (e.target.id === 'settingsModal') this.closeSettings();
        });

        // Settings
        document.getElementById('photoQuality').addEventListener('change', (e) => {
            this.settings.photoQuality = parseFloat(e.target.value);
            this.saveSettings();
        });
        document.getElementById('videoResolution').addEventListener('change', (e) => {
            this.settings.videoResolution = parseInt(e.target.value);
            this.saveSettings();
        });
        document.getElementById('defaultTimer').addEventListener('change', (e) => {
            this.settings.defaultTimer = parseInt(e.target.value);
            this.saveSettings();
        });
        document.getElementById('soundToggle').addEventListener('change', (e) => {
            this.settings.sound = e.target.checked;
            this.saveSettings();
        });
        document.getElementById('metadataToggle').addEventListener('change', (e) => {
            this.settings.metadata = e.target.checked;
            this.saveSettings();
        });

        // iOS 18 Features - Exposure Control
        document.getElementById('exposureSlider').addEventListener('input', (e) => {
            this.exposure = parseFloat(e.target.value);
            document.getElementById('exposureValue').textContent = this.exposure.toFixed(1);
        });

        // Zoom Control
        document.querySelectorAll('.zoom-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                document.querySelectorAll('.zoom-btn').forEach(b => b.classList.remove('active'));
                e.target.classList.add('active');
                this.zoom = parseFloat(e.target.dataset.zoom);
                this.applyZoom();
            });
        });

        // Photographic Styles
        document.querySelectorAll('.style-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                document.querySelectorAll('.style-btn').forEach(b => b.classList.remove('active'));
                e.currentTarget.classList.add('active');
                this.photographicStyle = e.currentTarget.dataset.style;
            });
        });

        // Pro Mode Controls (Samsung One UI 8)
        document.getElementById('isoSlider')?.addEventListener('input', (e) => {
            this.proControls.iso = parseInt(e.target.value);
            document.getElementById('isoValue').textContent = this.proControls.iso;
        });

        document.getElementById('shutterSpeed')?.addEventListener('change', (e) => {
            this.proControls.shutterSpeed = e.target.value;
        });

        document.getElementById('whiteBalance')?.addEventListener('change', (e) => {
            this.proControls.whiteBalance = e.target.value;
        });

        document.getElementById('focusSlider')?.addEventListener('input', (e) => {
            this.proControls.focus = parseInt(e.target.value);
            document.getElementById('focusValue').textContent =
                e.target.value == 50 ? 'Auto' : `${e.target.value}%`;
        });

        // Pro Mode Presets
        document.getElementById('saveProPreset')?.addEventListener('click', () => this.saveProPreset());
        document.getElementById('loadProPreset')?.addEventListener('click', () => this.loadProPreset());

    }

    setupTouchSupport() {
        const view = document.querySelector('.video-container');
        const points = new Map();
        let start = null, pinch = null, lastTap = null, frame = 0, pendingZoom = 1, exposureTimer;
        const interactive = e => e.target.closest('button,input,select,label,a,[role="button"],.zoom-control,.exposure-control');
        const distance = () => { const [a,b] = [...points.values()]; return Math.hypot(a.x-b.x,a.y-b.y); };
        const revealExposure = () => {
            if (!['photo','portrait'].includes(this.currentMode)) return;
            const control = document.getElementById('exposureControl');
            control.classList.remove('hidden');
            clearTimeout(exposureTimer);
            exposureTimer = setTimeout(() => control.classList.add('hidden'),5000);
        };
        view.addEventListener('pointerdown', e => {
            if (interactive(e) || e.button !== 0) return;
            points.set(e.pointerId,{x:e.clientX,y:e.clientY});
            view.setPointerCapture(e.pointerId);
            if(points.size===1) start={x:e.clientX,y:e.clientY,t:performance.now()};
            if(points.size===2) { pinch={distance:Math.max(1,distance()),zoom:this.zoom}; start=null; lastTap=null; }
            if(points.size>2) start=null;
        });
        view.addEventListener('pointermove', e => {
            if(!points.has(e.pointerId)) return;
            points.set(e.pointerId,{x:e.clientX,y:e.clientY});
            if(pinch && points.size===2) {
                pendingZoom=pinch.zoom*distance()/pinch.distance;
                if(!frame) frame=requestAnimationFrame(()=>{frame=0;this.setZoom(pendingZoom,false);});
            }
        });
        const finish = (e,cancel=false) => {
            if(!points.has(e.pointerId)) return;
            points.delete(e.pointerId);
            if(pinch) { if(points.size===0) pinch=null; start=null; return; }
            const origin=start; start=null;
            if(cancel || !origin || points.size) return;
            const dx=e.clientX-origin.x,dy=e.clientY-origin.y,elapsed=performance.now()-origin.t;
            if(Math.abs(dx)>65 && Math.abs(dx)>Math.abs(dy)*1.5 && elapsed<900 && !this.isRecording) {
                const tabs=[...document.querySelectorAll('.mode-tab')].filter(t=>t.getClientRects().length);
                const index=tabs.findIndex(t=>t.classList.contains('active'));
                tabs[index+(dx<0?1:-1)]?.click(); lastTap=null; return;
            }
            if(Math.hypot(dx,dy)>12) {lastTap=null;return;}
            if(elapsed>=550) {
                lastTap=null;
                const track=this.stream?.getVideoTracks?.()[0], caps=track?.getCapabilities?.()||{};
                const settings=track?.getSettings?.()||{};
                const locked=settings.focusMode==='manual' && settings.exposureMode==='manual';
                const mode=locked?'continuous':'manual';
                if(caps.focusMode?.includes(mode)&&caps.exposureMode?.includes(mode)) {
                    track.applyConstraints({advanced:[{focusMode:mode,exposureMode:mode}]}).then(()=>{
                        const actual=track.getSettings?.()||{};
                        this.showToast(actual.focusMode===mode&&actual.exposureMode===mode?(locked?'AE/AF automatique':'AE/AF verrouillé'):'Verrouillage AE/AF indisponible');
                    }).catch(()=>this.showToast('Verrouillage AE/AF indisponible'));
                } else this.showToast('Verrouillage AE/AF indisponible');
                return;
            }
            const now=performance.now();
            if(lastTap && now-lastTap.t<300 && Math.hypot(e.clientX-lastTap.x,e.clientY-lastTap.y)<30) {
                this.setZoom(this.zoom>1.1?1:2,true);lastTap=null;
            } else {
                lastTap={t:now,x:e.clientX,y:e.clientY};
                this.focusAt(e.clientX,e.clientY);revealExposure();
            }
        };
        view.addEventListener('pointerup',e=>finish(e));
        view.addEventListener('pointercancel',e=>finish(e,true));
        view.addEventListener('lostpointercapture',e=>finish(e,true));
        const swipeClose=(element,axis,close)=>{
            let origin=null;
            element.addEventListener('pointerdown',e=>{
                if(interactive(e)||!e.target.closest('.panel-header,.modal-header'))return;
                origin={id:e.pointerId,x:e.clientX,y:e.clientY};
                element.setPointerCapture(e.pointerId);
            });
            element.addEventListener('pointerup',e=>{
                if(origin?.id!==e.pointerId)return;
                const dx=e.clientX-origin.x,dy=e.clientY-origin.y;origin=null;
                if(axis==='x'?dx>70&&Math.abs(dy)<40:dy>70&&Math.abs(dx)<40)close();
            });
            element.addEventListener('pointercancel',()=>origin=null);
        };
        const panel=document.getElementById('sidePanel');
        swipeClose(panel,'x',()=>{if(panel.classList.contains('open'))this.toggleSidePanel();});
        swipeClose(document.getElementById('galleryModal'),'y',()=>this.closeGallery());
        swipeClose(document.getElementById('settingsModal'),'y',()=>this.closeSettings());
        this.adjustCameraForDevice();
    }

    getTouchDistance(touch1, touch2) {
        const dx = touch1.clientX - touch2.clientX;
        const dy = touch1.clientY - touch2.clientY;
        return Math.sqrt(dx * dx + dy * dy);
    }

    adjustCameraForDevice() {
        // Adjust camera constraints based on screen size
        const isMobile = window.innerWidth <= 768;

        if (isMobile) {
            // Lower resolution on mobile to improve performance
            this.settings.videoResolution = 720;
        }

        // Listen for orientation changes
        window.addEventListener('orientationchange', () => {
            setTimeout(() => {
                // Adjust canvas sizes after orientation change
                if (this.video.videoWidth && this.video.videoHeight) {
                    this.sizeCaptureCanvases();
                }
            }, 300);
        });

        // Handle resize events
        let resizeTimeout;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimeout);
            resizeTimeout = setTimeout(() => {
                this.handleResize();
            }, 250);
        });
    }

    handleResize() {
        // Adjust UI elements on resize
        const isMobile = window.innerWidth <= 768;

        // Close side panel on desktop if it was open
        // Keep the effects panel open across layout changes.
    }

    startVideoProcessing() {
        const processFrame = (timestamp) => {
            if (!this.video.paused && !this.video.ended) {
                // Throttle frame rate for better performance (60 FPS max)
                const elapsed = timestamp - this.lastFrameTime;
                const targetFrameTime = Math.max(this.isMobile ? 16.7 : 16.7, this.frameBudget);

                if (elapsed >= targetFrameTime) {
                    this.lastFrameTime = timestamp;
                    this.frameCount++;

                    const startedAt = performance.now();
                    // The three surfaces use the same cover box. Keeping the canvas in
                    // intrinsic video coordinates avoids CSS crop/mirror landmark drift.
                    this.ctx.save();
                    const zoomCrop = Math.min(1, 1 / this.digitalZoom);
                    const frameRatio = this.canvas.width / this.canvas.height;
                    const sourceRatio = this.video.videoWidth / this.video.videoHeight;
                    let sourceWidth, sourceHeight;
                    if (sourceRatio > frameRatio) {
                        sourceHeight = this.video.videoHeight * zoomCrop;
                        sourceWidth = sourceHeight * frameRatio;
                    } else {
                        sourceWidth = this.video.videoWidth * zoomCrop;
                        sourceHeight = sourceWidth / frameRatio;
                    }
                    const sourceX = (this.video.videoWidth - sourceWidth) / 2;
                    const sourceY = (this.video.videoHeight - sourceHeight) / 2;
                    this.frameCrop = { sourceX, sourceY, sourceWidth, sourceHeight };

                    if (this.facingMode === 'user') {
                        // Flip horizontally for front camera
                        this.ctx.scale(-1, 1);
                        this.ctx.drawImage(this.video, sourceX, sourceY, sourceWidth, sourceHeight, -this.canvas.width, 0, this.canvas.width, this.canvas.height);
                    } else {
                        this.ctx.drawImage(this.video, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, this.canvas.width, this.canvas.height);
                    }

                    this.ctx.restore();

                    this.updateFaceLandmarks(timestamp);

                    // Apply filters and effects
                    this.applyManualControls();
                    this.applyFilter();
                    if (this.teethWhitening > 0) this.applyTeethWhitening();
                    this.applyCreativeMode();

                    const cost = performance.now() - startedAt;
                    this.lastProcessingCost = cost;
                    this.frameBudget = cost > 18 ? Math.min(33.3, cost + 2) : Math.max(16.7, this.frameBudget - .5);

                    // Update histogram if visible (less frequently)
                    if (!document.getElementById('histogram').classList.contains('hidden') && this.frameCount % 3 === 0) {
                        this.updateHistogram();
                    }
                }
            }

            this.animationFrame = requestAnimationFrame(processFrame);
        };

        processFrame(0);
    }

    applyManualControls() {
        let imageData = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
        const data = imageData.data;

        // Apply exposure (iOS 18)
        const exposureFactor = 1 + (this.exposure * 0.5);

        // Apply Pro Mode ISO (affects brightness/noise simulation)
        let isoFactor = 1.0;
        if (this.currentMode === 'pro' && this.proControls.iso !== 400) {
            isoFactor = this.proControls.iso / 400; // Normalize around ISO 400
        }

        // Apply brightness and contrast
        const brightness = this.controls.brightness;
        const contrast = (this.controls.contrast - 100) * 2.55;
        const factor = (259 * (contrast + 255)) / (255 * (259 - contrast));

        // Pro Mode White Balance
        let wbR = 1.0, wbG = 1.0, wbB = 1.0;
        if (this.currentMode === 'pro' && this.proControls.whiteBalance !== 'auto') {
            const wb = this.proControls.whiteBalance;
            if (wb === 'daylight') {
                wbR = 1.0; wbG = 1.0; wbB = 1.0;
            } else if (wb === 'cloudy') {
                wbR = 1.1; wbG = 1.0; wbB = 0.95;
            } else if (wb === 'tungsten') {
                wbR = 0.8; wbG = 0.9; wbB = 1.2;
            } else if (wb === 'fluorescent') {
                wbR = 0.9; wbG = 1.0; wbB = 1.1;
            } else if (wb === 'shade') {
                wbR = 1.15; wbG = 1.0; wbB = 0.9;
            }
        }

        for (let i = 0; i < data.length; i += 4) {
            // Exposure
            data[i] *= exposureFactor;
            data[i + 1] *= exposureFactor;
            data[i + 2] *= exposureFactor;

            // ISO
            data[i] *= isoFactor;
            data[i + 1] *= isoFactor;
            data[i + 2] *= isoFactor;

            // White Balance (Pro Mode)
            data[i] *= wbR;
            data[i + 1] *= wbG;
            data[i + 2] *= wbB;

            // Contrast
            data[i] = factor * (data[i] - 128) + 128;
            data[i + 1] = factor * (data[i + 1] - 128) + 128;
            data[i + 2] = factor * (data[i + 2] - 128) + 128;

            // Brightness
            data[i] += brightness;
            data[i + 1] += brightness;
            data[i + 2] += brightness;

            // Saturation
            const gray = 0.2989 * data[i] + 0.5870 * data[i + 1] + 0.1140 * data[i + 2];
            const saturation = this.controls.saturation / 100;
            data[i] = gray + (data[i] - gray) * saturation;
            data[i + 1] = gray + (data[i + 1] - gray) * saturation;
            data[i + 2] = gray + (data[i + 2] - gray) * saturation;

            // Clamp values
            data[i] = Math.max(0, Math.min(255, data[i]));
            data[i + 1] = Math.max(0, Math.min(255, data[i + 1]));
            data[i + 2] = Math.max(0, Math.min(255, data[i + 2]));
        }

        // Apply Photographic Style (iOS 18)
        if (this.photographicStyle !== 'standard') {
            imageData = this.applyPhotographicStyle(imageData);
        }

        this.ctx.putImageData(imageData, 0, 0);

        // Apply blur (normal blur control)
        if (this.controls.blur > 0) {
            this.ctx.filter = `blur(${this.controls.blur}px)`;
            this.ctx.drawImage(this.canvas, 0, 0);
            this.ctx.filter = 'none';
        }

        // Apply Pro Mode Focus (simulates focus distance with blur)
        if (this.currentMode === 'pro' && this.proControls.focus !== 50) {
            const focusBlur = Math.abs(this.proControls.focus - 50) / 10; // 0-5px blur
            if (focusBlur > 0.5) {
                this.ctx.filter = `blur(${focusBlur}px)`;
                this.ctx.drawImage(this.canvas, 0, 0);
                this.ctx.filter = 'none';
            }
        }

        // Apply vignette
        if (this.controls.vignette > 0) {
            this.applyVignette(this.controls.vignette / 100);
        }
    }

    applyFilter() {
        const imageData = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
        const data = imageData.data;

        switch (this.currentFilter) {
            case 'vintage':
                for (let i = 0; i < data.length; i += 4) {
                    const r = data[i];
                    const g = data[i + 1];
                    const b = data[i + 2];
                    data[i] = r * 0.9 + g * 0.5 + b * 0.1;
                    data[i + 1] = r * 0.3 + g * 0.8 + b * 0.1;
                    data[i + 2] = r * 0.2 + g * 0.3 + b * 0.5;
                }
                break;

            case 'cyberpunk':
                for (let i = 0; i < data.length; i += 4) {
                    data[i] = data[i] * 0.5;
                    data[i + 1] = data[i + 1] * 1.2;
                    data[i + 2] = data[i + 2] * 1.5;
                }
                break;

            case 'vaporwave':
                for (let i = 0; i < data.length; i += 4) {
                    data[i] = data[i] * 1.3;
                    data[i + 1] = data[i + 1] * 0.8;
                    data[i + 2] = data[i + 2] * 1.5;
                }
                break;

            case 'noir':
                for (let i = 0; i < data.length; i += 4) {
                    const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
                    data[i] = gray;
                    data[i + 1] = gray;
                    data[i + 2] = gray;
                }
                break;

            case 'glitch':
                this.applyGlitchEffect(data);
                break;

            case 'neon':
                for (let i = 0; i < data.length; i += 4) {
                    data[i] = Math.min(255, data[i] * 1.5);
                    data[i + 1] = Math.min(255, data[i + 1] * 1.3);
                    data[i + 2] = Math.min(255, data[i + 2] * 1.8);
                }
                break;

            case 'thermal':
                for (let i = 0; i < data.length; i += 4) {
                    const avg = (data[i] + data[i + 1] + data[i + 2]) / 3;
                    if (avg < 85) {
                        data[i] = 0;
                        data[i + 1] = 0;
                        data[i + 2] = avg * 3;
                    } else if (avg < 170) {
                        data[i] = (avg - 85) * 3;
                        data[i + 1] = avg * 1.5;
                        data[i + 2] = 0;
                    } else {
                        data[i] = 255;
                        data[i + 1] = (255 - avg) * 3;
                        data[i + 2] = 0;
                    }
                }
                break;
        }

        this.ctx.putImageData(imageData, 0, 0);
    }

    updateFaceLandmarks(timestamp) {
        // Inference runs at ~15 fps; the last good mask is reused between frames.
        if (!this.faceLandmarker || this.landmarkBusy || timestamp - this.lastLandmarkAt < 66) return;
        try {
            this.landmarkBusy = true;
            this.lastFaceResult = this.faceLandmarker.detectForVideo(this.video, timestamp);
            this.lastLandmarkAt = timestamp;
        } catch (error) {
            console.warn('Face landmark frame skipped:', error);
        } finally {
            this.landmarkBusy = false;
        }
    }

    applyTeethWhitening() {
        const strength = this.teethWhitening / 100;
        if (!strength) return;
        const landmarks = this.lastFaceResult?.faceLandmarks?.[0];
        if (!landmarks) return;
        // MediaPipe outer-mouth contour, contracted toward its centre to avoid lips.
        const mouth = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 308, 324, 318, 402, 317, 14, 87].map(i => landmarks[i]);
        if (mouth.some(point => !point)) return;
        const w = this.canvas.width, h = this.canvas.height;
        const crop = this.frameCrop || { sourceX: 0, sourceY: 0, sourceWidth: this.video.videoWidth, sourceHeight: this.video.videoHeight };
        const toCanvas = (p) => ({
            x: ((p.x * this.video.videoWidth - crop.sourceX) / crop.sourceWidth) * w,
            y: ((p.y * this.video.videoHeight - crop.sourceY) / crop.sourceHeight) * h
        });
        const projectedMouth = mouth.map(toCanvas);
        const centre = projectedMouth.reduce((sum, p) => ({ x: sum.x + p.x / mouth.length, y: sum.y + p.y / mouth.length }), { x: 0, y: 0 });
        const maskCentreX = this.facingMode === 'user' ? w - centre.x : centre.x;
        const mask = document.createElement('canvas'); mask.width = w; mask.height = h;
        const m = mask.getContext('2d', { willReadFrequently: true });
        m.save(); m.filter = `blur(${Math.max(2, Math.round(w / 280))}px)`;
        m.fillStyle = '#fff'; m.beginPath();
        projectedMouth.forEach((p, index) => {
            // Front camera pixels were mirrored before drawing to the canvas.
            const mirroredX = this.facingMode === 'user' ? w - p.x : p.x;
            const x = mirroredX * .78 + maskCentreX * .22;
            const y = p.y * .78 + centre.y * .22;
            index ? m.lineTo(x, y) : m.moveTo(x, y);
        });
        m.closePath(); m.fill(); m.restore();
        const pixels = this.ctx.getImageData(0, 0, w, h);
        const alpha = m.getImageData(0, 0, w, h).data;
        for (let i = 0; i < pixels.data.length; i += 4) {
            const edge = alpha[i + 3] / 255;
            if (edge < .02) continue;
            const r = pixels.data[i], g = pixels.data[i + 1], b = pixels.data[i + 2];
            const luma = .2126 * r + .7152 * g + .0722 * b;
            const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
            // Dark oral cavity and saturated tongue/lips receive virtually no treatment.
            const toothConfidence = Math.max(0, Math.min(1, (luma - 58) / 105)) * Math.max(0, 1 - chroma * 1.35);
            const amount = edge * toothConfidence * .52 * strength;
            if (!amount) continue;
            const neutral = (r + g + b) / 3;
            const lift = Math.min(255, neutral + 32 * toothConfidence * strength);
            pixels.data[i] = r + (lift - r) * amount;
            pixels.data[i + 1] = g + (lift - g) * amount;
            pixels.data[i + 2] = b + (lift - b) * amount;
        }
        this.ctx.putImageData(pixels, 0, 0);
    }

    applyGlitchEffect(data) {
        const glitchIntensity = 0.05;
        const width = this.canvas.width;

        for (let i = 0; i < data.length; i += 4) {
            if (Math.random() < glitchIntensity) {
                const offset = Math.floor(Math.random() * 20 - 10) * 4;
                const sourceIndex = Math.max(0, Math.min(data.length - 4, i + offset));

                data[i] = data[sourceIndex];
                data[i + 1] = data[sourceIndex + 1];
                data[i + 2] = data[sourceIndex + 2];
            }

            // RGB split
            if (Math.random() < 0.01) {
                data[i] = data[Math.min(data.length - 4, i + 8)];
                data[i + 2] = data[Math.max(0, i - 8)];
            }
        }
    }

    applyCreativeMode() {
        this.effectCtx.clearRect(0, 0, this.effectCanvas.width, this.effectCanvas.height);

        switch (this.currentCreativeMode) {
            case 'particles':
                this.renderParticles();
                break;

            case 'double-exposure':
                this.applyDoubleExposure();
                break;

            case 'portrait':
                this.applyPortraitMode();
                break;

            case 'kaleidoscope':
                this.applyKaleidoscope();
                break;

            case 'pixelate':
                this.applyPixelate();
                break;

            case 'face-ar':
                // Face AR would require face detection library
                this.showToast('Mode AR en développement', 'warning');
                break;
        }
    }

    renderParticles() {
        // Add new particles
        if (Math.random() < 0.3) {
            this.particles.push({
                x: Math.random() * this.effectCanvas.width,
                y: this.effectCanvas.height,
                vx: Math.random() * 2 - 1,
                vy: -Math.random() * 3 - 1,
                life: 1.0,
                size: Math.random() * 4 + 2
            });
        }

        // Update and draw particles
        this.effectCtx.fillStyle = 'rgba(0, 243, 255, 0.8)';
        this.particles = this.particles.filter(p => {
            p.x += p.vx;
            p.y += p.vy;
            p.life -= 0.01;

            if (p.life > 0) {
                this.effectCtx.globalAlpha = p.life;
                this.effectCtx.beginPath();
                this.effectCtx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
                this.effectCtx.fill();
                return true;
            }
            return false;
        });
        this.effectCtx.globalAlpha = 1;
    }

    applyDoubleExposure() {
        // Create a mirrored/shifted version
        this.effectCtx.globalAlpha = 0.5;
        this.effectCtx.drawImage(this.canvas, this.canvas.width * 0.1, this.canvas.height * 0.1,
            this.canvas.width * 0.8, this.canvas.height * 0.8);
        this.effectCtx.globalAlpha = 1;
    }

    applyPortraitMode() {
        // Simple blur around edges (simulated depth of field)
        const gradient = this.effectCtx.createRadialGradient(
            this.effectCanvas.width / 2, this.effectCanvas.height / 2, this.effectCanvas.width * 0.3,
            this.effectCanvas.width / 2, this.effectCanvas.height / 2, this.effectCanvas.width * 0.6
        );
        gradient.addColorStop(0, 'rgba(0, 0, 0, 0)');
        gradient.addColorStop(1, 'rgba(0, 0, 0, 0.6)');

        this.effectCtx.fillStyle = gradient;
        this.effectCtx.fillRect(0, 0, this.effectCanvas.width, this.effectCanvas.height);
    }

    applyKaleidoscope() {
        const centerX = this.canvas.width / 2;
        const centerY = this.canvas.height / 2;
        const segments = 8;

        for (let i = 0; i < segments; i++) {
            this.effectCtx.save();
            this.effectCtx.translate(centerX, centerY);
            this.effectCtx.rotate((i * Math.PI * 2) / segments);
            this.effectCtx.scale(i % 2 === 0 ? 1 : -1, 1);
            this.effectCtx.drawImage(this.canvas, -centerX, -centerY);
            this.effectCtx.restore();
        }
    }

    applyPixelate() {
        const size = 10;
        const w = this.canvas.width;
        const h = this.canvas.height;

        this.ctx.imageSmoothingEnabled = false;
        this.ctx.drawImage(this.canvas, 0, 0, w / size, h / size);
        this.ctx.drawImage(this.canvas, 0, 0, w / size, h / size, 0, 0, w, h);
        this.ctx.imageSmoothingEnabled = true;
    }

    applyVignette(intensity) {
        const gradient = this.ctx.createRadialGradient(
            this.canvas.width / 2, this.canvas.height / 2, this.canvas.width * 0.3,
            this.canvas.width / 2, this.canvas.height / 2, this.canvas.width * 0.7
        );
        gradient.addColorStop(0, 'rgba(0, 0, 0, 0)');
        gradient.addColorStop(1, `rgba(0, 0, 0, ${intensity})`);

        this.ctx.fillStyle = gradient;
        this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    }

    async handleCapture() {
        if (this.currentMode === 'photo') {
            await this.takePhoto();
        } else if (this.currentMode === 'video') {
            if (this.isRecording) {
                this.stopRecording();
            } else {
                await this.startRecording();
            }
        } else if (this.currentMode === 'timelapse') {
            await this.startTimelapse();
        }
    }

    async takePhoto() {
        if (this.timerSeconds > 0) {
            await this.runTimer();
        }

        // Play shutter sound
        if (this.settings.sound) {
            this.playShutterSound();
        }

        // Flash effect
        this.flashEffect();

        // Capture from canvas (with all effects applied)
        const dataUrl = this.canvas.toDataURL('image/jpeg', this.settings.photoQuality);

        // Save to gallery
        const item = {
            id: Date.now(),
            type: 'photo',
            data: dataUrl,
            timestamp: new Date().toISOString(),
            filter: this.currentFilter,
            mode: this.currentCreativeMode
        };

        this.gallery.unshift(item);
        this.saveGallery();
        this.showToast('Photo capturée !', 'success');
    }

    async startRecording() {
        try {
            // Update UI
            this.isRecording = true;
            document.getElementById('captureBtn').classList.add('recording');
            document.getElementById('recordingIndicator').classList.remove('hidden');

            // Get canvas stream
            const canvasStream = this.canvas.captureStream(30);

            // Camera was often opened in photo mode, so acquire audio on demand.
            const audioStream = this.stream.getAudioTracks().length ? this.stream : await navigator.mediaDevices.getUserMedia({ audio: true });
            const audioTrack = audioStream.getAudioTracks()[0];
            if (audioTrack) {
                canvasStream.addTrack(audioTrack);
            }

            // Safari advertises MP4/H.264 on recent iOS; negotiate instead of forcing WebM.
            const mimeType = this.getRecordingMimeType();
            if (!window.MediaRecorder) throw new Error('MediaRecorder is not supported by this browser');
            this.recordedChunks = [];
            const options = { videoBitsPerSecond: 5000000 };
            if (mimeType) options.mimeType = mimeType;
            this.recordingMimeType = mimeType || 'video/mp4';
            this.mediaRecorder = new MediaRecorder(canvasStream, options);

            this.mediaRecorder.ondataavailable = (e) => {
                if (e.data.size > 0) {
                    this.recordedChunks.push(e.data);
                }
            };

            this.mediaRecorder.onstop = () => {
                const type = this.mediaRecorder.mimeType || this.recordingMimeType;
                const blob = new Blob(this.recordedChunks, { type });
                const url = URL.createObjectURL(blob);

                const item = {
                    id: Date.now(),
                    type: 'video',
                    data: url,
                    timestamp: new Date().toISOString(),
                    filter: this.currentFilter,
                    mode: this.currentCreativeMode
                };

                this.gallery.unshift(item);
                this.saveGallery();
                this.showToast('Vidéo enregistrée !', 'success');
            };

            // Start recording
            this.mediaRecorder.start();
            this.startRecordingTimer();

        } catch (error) {
            console.error('Recording error:', error);
            this.showToast('Erreur d\'enregistrement', 'error');
        }
    }

    getRecordingMimeType() {
        const candidates = [
            'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
            'video/mp4',
            'video/webm;codecs=vp9,opus',
            'video/webm;codecs=vp8,opus',
            'video/webm'
        ];
        return candidates.find(type => MediaRecorder.isTypeSupported?.(type)) || '';
    }

    stopRecording() {
        if (this.mediaRecorder && this.isRecording) {
            this.mediaRecorder.stop();
            this.isRecording = false;
            document.getElementById('captureBtn').classList.remove('recording');
            document.getElementById('recordingIndicator').classList.add('hidden');
            this.stopRecordingTimer();
        }
    }

    startRecordingTimer() {
        let seconds = 0;
        this.recordingTimerInterval = setInterval(() => {
            seconds++;
            const mins = Math.floor(seconds / 60);
            const secs = seconds % 60;
            document.getElementById('recordingTime').textContent =
                `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        }, 1000);
    }

    stopRecordingTimer() {
        if (this.recordingTimerInterval) {
            clearInterval(this.recordingTimerInterval);
            this.recordingTimerInterval = null;
        }
    }

    async startTimelapse() {
        this.showToast('Mode Time-lapse activé', 'success');
        // Time-lapse would capture photos at intervals and compile them
        // This is a simplified version
        for (let i = 0; i < 10; i++) {
            await this.takePhoto();
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }

    async runTimer() {
        return new Promise(resolve => {
            let count = this.timerSeconds;
            const countdown = document.getElementById('timerCountdown');
            const countdownNumber = countdown.querySelector('.countdown-number');

            countdown.classList.remove('hidden');

            const interval = setInterval(() => {
                countdownNumber.textContent = count;
                countdownNumber.style.animation = 'none';
                setTimeout(() => {
                    countdownNumber.style.animation = 'countdownScale 1s ease-in-out';
                }, 10);

                count--;

                if (count < 0) {
                    clearInterval(interval);
                    countdown.classList.add('hidden');
                    resolve();
                }
            }, 1000);
        });
    }

    playShutterSound() {
        const audio = new Audio('data:audio/wav;base64,UklGRnoGAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQoGAACBhYqFbF1fdJivrJBhNjVgodDbq2EcBj+a2/LDciUFLIHO8tiJNwgZaLvt559NEAxQp+PwtmMcBjiR1/LMeSwFJHfH8N2QQAoUXrTp66hVFApGn+DyvmwhBjKM0fPTgjMGHm7A7+OZRQ0PVqjn77BdGww9lem6bBwHNYnP9dGANQcZab3w6J5PEA5Uq+fwsGEeDDCJ0vTXfzgGH2u+8Oid');
        audio.play().catch(() => {});
    }

    flashEffect() {
        const flash = document.createElement('div');
        flash.style.cssText = `
            position: fixed;
            inset: 0;
            background: white;
            z-index: 10000;
            animation: flash 0.3s ease-out;
            pointer-events: none;
        `;
        document.body.appendChild(flash);
        setTimeout(() => flash.remove(), 300);

        const style = document.createElement('style');
        style.textContent = '@keyframes flash { from { opacity: 1; } to { opacity: 0; } }';
        document.head.appendChild(style);
    }

    async switchCamera() {
        // If device has multiple cameras, cycle through them
        if (this.cameras.length > 2) {
            this.currentCameraIndex = (this.currentCameraIndex + 1) % this.cameras.length;
            const selectedCamera = this.cameras[this.currentCameraIndex];

            // Stop current stream
            if (this.stream) {
                this.stream.getTracks().forEach(track => track.stop());
            }

            // Use specific camera device ID
            const constraints = {
                video: {
                    deviceId: { exact: selectedCamera.deviceId },
                    width: { ideal: 1920 },
                    height: { ideal: 1080 }
                },
                audio: this.currentMode === 'video'
            };

            try {
                this.stream = await navigator.mediaDevices.getUserMedia(constraints);
                this.video.srcObject = this.stream;

                await new Promise(resolve => {
                    this.video.onloadedmetadata = () => {
                        this.video.play();
                        resolve();
                    };
                });

                // Keep output/capture in the same 9:16 frame after a camera change.
                this.sizeCaptureCanvases();
                await this.resetToNaturalFieldOfView();

                // Determine if this is front or back camera
                const label = selectedCamera.label.toLowerCase();
                if (label.includes('front') || label.includes('user')) {
                    this.facingMode = 'user';
                    this.video.classList.add('mirrored');
                } else {
                    this.facingMode = 'environment';
                    this.video.classList.remove('mirrored');
                }

                this.showToast(`Caméra: ${selectedCamera.label || 'Caméra ' + (this.currentCameraIndex + 1)}`, 'success');
            } catch (error) {
                console.error('Error switching camera:', error);
                this.showToast('Erreur lors du changement de caméra', 'error');
            }
        } else {
            // Simple front/back switch for devices with 2 cameras
            this.facingMode = this.facingMode === 'user' ? 'environment' : 'user';

            // Stop current stream
            if (this.stream) {
                this.stream.getTracks().forEach(track => track.stop());
            }

            // Setup new camera
            await this.setupCamera();
            /* Camera switch is visually self-evident. */
        }
    }

    toggleSidePanel() {
        document.getElementById('sidePanel').classList.toggle('open');
    }

    toggleGrid() {
        document.getElementById('gridOverlay').classList.toggle('hidden');
        document.getElementById('gridBtn').classList.toggle('active');
    }

    toggleHistogram() {
        document.getElementById('histogram').classList.toggle('hidden');
        document.getElementById('histogramBtn').classList.toggle('active');
    }

    toggleFlash() {
        document.getElementById('flashBtn').classList.toggle('active');
        // Flash would be implemented with device flash API if available
        this.showToast('Flash basculé', 'success');
    }

    cycleTimer() {
        const timers = [0, 3, 5, 10];
        const currentIndex = timers.indexOf(this.timerSeconds);
        const nextIndex = (currentIndex + 1) % timers.length;
        this.timerSeconds = timers[nextIndex];

        const btn = document.getElementById('timerBtn');

        if (this.timerSeconds === 0) {
            btn.classList.remove('active');
            this.showToast('Timer désactivé', 'success');
        } else {
            btn.classList.add('active');
            this.showToast(`Timer: ${this.timerSeconds}s`, 'success');
        }
    }

    updateHistogram() {
        const imageData = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
        const data = imageData.data;

        const histogram = new Array(256).fill(0);

        for (let i = 0; i < data.length; i += 4) {
            const brightness = Math.floor((data[i] + data[i + 1] + data[i + 2]) / 3);
            histogram[brightness]++;
        }

        const max = Math.max(...histogram);
        const hCanvas = document.getElementById('histogramCanvas');
        const hCtx = hCanvas.getContext('2d');

        hCtx.fillStyle = '#000';
        hCtx.fillRect(0, 0, 256, 100);

        hCtx.fillStyle = '#00f3ff';
        for (let i = 0; i < 256; i++) {
            const height = (histogram[i] / max) * 100;
            hCtx.fillRect(i, 100 - height, 1, height);
        }
    }

    async focusAt(x, y) {
        this.showFocusIndicator(x, y);
        const track = this.stream?.getVideoTracks?.()[0];
        const capabilities = track?.getCapabilities?.() || {};
        const constraints = {};
        if (capabilities.focusMode?.includes('single-shot')) constraints.focusMode = 'single-shot';
        if (capabilities.exposureMode?.includes('continuous')) constraints.exposureMode = 'continuous';
        if (Object.keys(constraints).length) {
            try { await track.applyConstraints({ advanced: [constraints] }); } catch (_) { /* browser may expose but reject a capability */ }
        }
    }

    showFocusIndicator(x, y) {
        const indicator = document.getElementById('focusIndicator');
        indicator.style.left = `${x}px`;
        indicator.style.top = `${y}px`;
        indicator.classList.add('active');

        setTimeout(() => {
            indicator.classList.remove('active');
        }, 1000);
    }

    openGallery() {
        document.getElementById('galleryModal').classList.remove('hidden');
        this.updateGallery();
    }

    closeGallery() {
        document.getElementById('galleryModal').classList.add('hidden');
    }

    updateGallery() {
        const grid = document.getElementById('galleryGrid');
        grid.innerHTML = '';

        if (this.gallery.length === 0) {
            grid.innerHTML = '<p style="grid-column: 1/-1; text-align: center; color: var(--text-dim);">Aucune photo ou vidéo</p>';
            return;
        }

        this.gallery.forEach(item => {
            const div = document.createElement('div');
            div.className = 'gallery-item';

            if (item.type === 'photo') {
                const img = document.createElement('img');
                img.src = item.data;
                img.alt = 'Photo';
                div.appendChild(img);
            } else if (item.type === 'video') {
                const video = document.createElement('video');
                video.src = item.data;
                video.controls = false;
                div.appendChild(video);

                const playIcon = document.createElement('div');
                playIcon.className = 'play-icon';
                playIcon.innerHTML = '<svg class="nexus-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M8 5l12 7-12 7Z" fill="currentColor" stroke="none"/></svg>';
                div.appendChild(playIcon);
            }

            div.addEventListener('click', () => this.viewMedia(item));
            grid.appendChild(div);
        });
    }

    viewMedia(item) {
        const host = document.getElementById('viewerMedia');
        host.replaceChildren();
        const media = document.createElement(item.type === 'photo' ? 'img' : 'video');
        media.src = item.data;
        if (item.type === 'video') { media.controls = true; media.autoplay = true; media.playsInline = true; }
        host.appendChild(media);
        const extension = item.type === 'photo' ? 'jpg' : (this.recordingMimeType?.includes('mp4') ? 'mp4' : 'webm');
        const download = document.getElementById('downloadMediaBtn');
        download.href = item.data; download.download = `nexus-${item.type}-${item.id}.${extension}`;
        document.getElementById('mediaViewer').classList.remove('hidden');
    }

    closeMediaViewer() {
        const host = document.getElementById('viewerMedia');
        host.querySelector('video')?.pause();
        host.replaceChildren();
        document.getElementById('mediaViewer').classList.add('hidden');
    }

    openSettings() {
        document.getElementById('settingsModal').classList.remove('hidden');
    }

    closeSettings() {
        document.getElementById('settingsModal').classList.add('hidden');
    }

    loadSettings() {
        const saved = localStorage.getItem('nexusSettings');
        if (saved) {
            this.settings = { ...this.settings, ...JSON.parse(saved) };

            document.getElementById('photoQuality').value = this.settings.photoQuality;
            document.getElementById('videoResolution').value = this.settings.videoResolution;
            document.getElementById('defaultTimer').value = this.settings.defaultTimer;
            document.getElementById('soundToggle').checked = this.settings.sound;
            document.getElementById('metadataToggle').checked = this.settings.metadata;
        }
    }

    saveSettings() {
        localStorage.setItem('nexusSettings', JSON.stringify(this.settings));
    }

    saveGallery() {
        localStorage.setItem('nexusGallery', JSON.stringify(this.gallery));
    }

    // Zoom functionality
    applyZoom() { this.setZoom(this.zoom, true); }

    setZoom(value, announce = false) {
        const track = this.stream?.getVideoTracks?.()[0];
        const capabilities = track?.getCapabilities?.() || {};
        // A synthetic 0.5× cannot reveal more of the sensor. Keep 1× natural
        // unless the physical camera explicitly exposes a wider zoom range.
        const min = capabilities.zoom?.min ?? 1, max = capabilities.zoom?.max ?? 10;
        this.zoom = Math.max(min, Math.min(max, value));
        document.querySelectorAll('.zoom-btn').forEach(btn => btn.classList.toggle('active', Math.abs(parseFloat(btn.dataset.zoom) - this.zoom) < .05));
        if (!track) return;
        if (capabilities.zoom) {
            track.applyConstraints({ advanced: [{ zoom: this.zoom }] })
                .catch(() => this.applyDigitalZoom());
        } else this.applyDigitalZoom();
        if (announce) this.showToast(`Zoom: ${this.zoom.toFixed(1)}×`, 'success');
    }

    applyDigitalZoom() {
        this.digitalZoom = this.zoom;
        // The canvas remains the single source of truth for preview and capture.
        this.video.style.transform = this.facingMode === 'user' ? 'scaleX(-1)' : 'none';
    }

    // Photographic Styles (iOS 18)
    applyPhotographicStyle(imageData) {
        const data = imageData.data;

        switch (this.photographicStyle) {
            case 'vibrant':
                for (let i = 0; i < data.length; i += 4) {
                    data[i] = Math.min(255, data[i] * 1.3);
                    data[i + 1] = Math.min(255, data[i + 1] * 1.3);
                    data[i + 2] = Math.min(255, data[i + 2] * 1.3);
                }
                break;

            case 'warm':
                for (let i = 0; i < data.length; i += 4) {
                    data[i] = Math.min(255, data[i] * 1.15); // More red
                    data[i + 1] = Math.min(255, data[i + 1] * 1.05); // Slight green
                    data[i + 2] = Math.min(255, data[i + 2] * 0.9); // Less blue
                }
                break;

            case 'cool':
                for (let i = 0; i < data.length; i += 4) {
                    data[i] = Math.min(255, data[i] * 0.9); // Less red
                    data[i + 1] = Math.min(255, data[i + 1] * 1.05); // Slight green
                    data[i + 2] = Math.min(255, data[i + 2] * 1.15); // More blue
                }
                break;

            case 'dramatic':
                for (let i = 0; i < data.length; i += 4) {
                    // Increase contrast
                    const r = data[i];
                    const g = data[i + 1];
                    const b = data[i + 2];
                    const avg = (r + g + b) / 3;

                    if (avg < 128) {
                        data[i] = r * 0.7;
                        data[i + 1] = g * 0.7;
                        data[i + 2] = b * 0.7;
                    } else {
                        data[i] = Math.min(255, r * 1.3);
                        data[i + 1] = Math.min(255, g * 1.3);
                        data[i + 2] = Math.min(255, b * 1.3);
                    }
                }
                break;

            case 'natural':
                for (let i = 0; i < data.length; i += 4) {
                    // Subtle desaturation
                    const gray = 0.2989 * data[i] + 0.5870 * data[i + 1] + 0.1140 * data[i + 2];
                    data[i] = gray + (data[i] - gray) * 0.85;
                    data[i + 1] = gray + (data[i + 1] - gray) * 0.85;
                    data[i + 2] = gray + (data[i + 2] - gray) * 0.85;
                }
                break;
        }

        return imageData;
    }

    // Pro Mode Preset Management (Samsung One UI 8)
    saveProPreset() {
        const preset = {
            name: `Preset ${this.proPresets.length + 1}`,
            iso: this.proControls.iso,
            shutterSpeed: this.proControls.shutterSpeed,
            whiteBalance: this.proControls.whiteBalance,
            focus: this.proControls.focus,
            timestamp: Date.now()
        };

        this.proPresets.push(preset);
        localStorage.setItem('nexusProPresets', JSON.stringify(this.proPresets));
        this.showToast(`Preset "${preset.name}" sauvegardé !`, 'success');
    }

    loadProPreset() {
        if (this.proPresets.length === 0) {
            this.showToast('Aucun preset sauvegardé', 'warning');
            return;
        }

        // Load most recent preset
        const preset = this.proPresets[this.proPresets.length - 1];

        this.proControls.iso = preset.iso;
        this.proControls.shutterSpeed = preset.shutterSpeed;
        this.proControls.whiteBalance = preset.whiteBalance;
        this.proControls.focus = preset.focus;

        // Update UI
        document.getElementById('isoSlider').value = preset.iso;
        document.getElementById('isoValue').textContent = preset.iso;
        document.getElementById('shutterSpeed').value = preset.shutterSpeed;
        document.getElementById('whiteBalance').value = preset.whiteBalance;
        document.getElementById('focusSlider').value = preset.focus;
        document.getElementById('focusValue').textContent =
            preset.focus == 50 ? 'Auto' : `${preset.focus}%`;

        this.showToast(`Preset "${preset.name}" chargé !`, 'success');
    }

    showToast(message, type = 'success') {
        const toast = document.getElementById('toast');
        toast.textContent = message;
        toast.className = `toast ${type}`;
        toast.classList.remove('hidden');

        setTimeout(() => {
            toast.classList.add('hidden');
        }, 3000);
    }
}

// Initialize app when DOM is ready
// iOS Chrome/Safari report a layout viewport taller than the actually visible
// viewport while their address bar is open. Track visualViewport so the footer
// always remains above browser chrome.
const syncAppViewportHeight = () => {
    const viewport = window.visualViewport;
    const height = viewport ? viewport.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-height', `${Math.round(height)}px`);
};

syncAppViewportHeight();
window.addEventListener('resize', syncAppViewportHeight, { passive: true });
window.addEventListener('orientationchange', syncAppViewportHeight, { passive: true });
window.visualViewport?.addEventListener('resize', syncAppViewportHeight, { passive: true });
window.visualViewport?.addEventListener('scroll', syncAppViewportHeight, { passive: true });
window.addEventListener('pagehide', () => {
    window.nexusCamera?.stream?.getTracks().forEach(track => track.stop());
}, { passive: true });

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        window.nexusCamera = new NexusCamera();
    });
} else {
    window.nexusCamera = new NexusCamera();
}
