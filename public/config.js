// config.js

/**
 * Scanner Map Configuration
 * This file contains all configurable settings for the Scanner Map application
 */

const config = {
  // Map settings
  map: {
    defaultCenter: [39.078925, -76.933018], // Default center coordinates on load
    defaultZoom: 13,
    maxZoom: 18, // Changing this may break tracking new calls!
    minZoom: 6,
    attribution: '&copy; OpenStreetMap contributors &copy; Scanner Map V2.0',
    timeZone: 'America/New_York', // Time zone for display
  },
   
  // Time settings
  time: {
    defaultTimeRangeHours: 12, // Default time range in hours
  },
  
  // Marker icons
  icons: {
    // One pin shape for every call; its colour and symbol say which service it is.
    // default: anything that is not police, fire or medical. crash: vehicle crashes.
    default: {
      iconUrl: 'pin-other.svg',
      iconSize: [25, 41],
      iconAnchor: [12.5, 40],
      popupAnchor: [0, -34]
    },
    pd: {
      iconUrl: 'pin-police.svg',
      iconSize: [25, 41],
      iconAnchor: [12.5, 40],
      popupAnchor: [0, -34]
    },
    fire: {
      iconUrl: 'pin-fire.svg',
      iconSize: [25, 41],
      iconAnchor: [12.5, 40],
      popupAnchor: [0, -34]
    },
    ems: {
      iconUrl: 'pin-ems.svg',
      iconSize: [25, 41],
      iconAnchor: [12.5, 40],
      popupAnchor: [0, -34]
    },
    crash: {
      iconUrl: 'pin-crash.svg',
      iconSize: [25, 41],
      iconAnchor: [12.5, 40],
      popupAnchor: [0, -34]
    }
  },

  // Audio settings
  audio: {
    notificationSound: '/notification-sound.mp3',
  },
  
  // Marker classification rules
  markerClassification: {
    // The tag of the talkgroup (the "Tag" column of your talkgroup list, such as
    // "Law Dispatch" or "Fire-Tac") is checked first. A tag that starts with one
    // of these words gets that icon. Upper and lower case do not matter.
    tags: {
      police: ['Law'],
      fire: ['Fire'],
      ems: ['EMS']
    },
    // Then the call's category. A category that contains one of these words:
    // crash gets the crash pin on any talkgroup; ems turns a fire pin into the
    // medical pin (fire and EMS often share a dispatch channel).
    categories: {
      crash: ['COLLISION', 'MVC', 'CRASH'],
      ems: ['MEDICAL', 'INJURED', 'UNCONSCIOUS', 'CONSCIOUSNESS', 'BREATHING', 'PASSED OUT', 'OVERDOSE', 'CARDIAC', 'STROKE', 'SEIZURE']
    },
    // When the category says nothing ("OTHER" or none), the call's own words:
    // a fire call that says one of these gets the medical pin.
    words: {
      ems: ['MEDICAL INCIDENT', 'MEDICAL CALL', 'MEDICAL EMERGENCY', 'EMS CALL']
    },
    // Used when the tag decides nothing: looks at talkgroup names.
    // Format: { type: [string match patterns] }
    // Add your own channels' names here, for example 'Metro PD Dispatch'.
    police: [
      'Police'
    ],
    fire: [
      'Fire'
    ],
    // Then the recording's file name, for recorders that put the agency
    // there, for example police: ['Metro_PD'].
    audioPaths: {
      police: [],
      fire: []
    }
  },
  
  // Heatmap settings
  heatmap: {
    defaultIntensity: 5,
    radius: 25,
    blur: 19,
    maxZoom: 17
  },
  
  // Map styling
  mapStyles: {
    dayLayer: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    satelliteBaseLayer: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    // Street names and place names drawn over the satellite picture. Both need no key.
    satelliteLabelsLayer: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
    satellitePlacesLayer: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'
  },
  
  // Animation settings (Changing this may break tracking new calls!)
  animation: {
    zoomOutLevel: 13,
    targetZoom: 17,
    duration: 1
  },
  
  // Address search in the admin's marker tools
  geocoding: {
    // Minimum characters required to trigger search
    minQueryLength: 3
  }
};

// Function to fetch geocoding configuration from server
async function fetchGeocodingConfig() {
  try {
    const response = await fetch('/api/config/geocoding');
    const data = await response.json();

    // Keys are never sent to the browser; all lookups go through the server.
    config.geocoding.provider = data.provider || 'free';
    console.log(`[Config] Geocoding via server (${config.geocoding.provider})`);
  } catch (error) {
    console.error('Error fetching geocoding configuration:', error);
  }
}

// Fetch map defaults (center/zoom) set by the setup wizard's auto-locate.
async function fetchMapConfig() {
  try {
    const response = await fetch('/api/config/map');
    const data = await response.json();
    if (Array.isArray(data.center) && data.center.length === 2) {
      config.map.defaultCenter = data.center;
    }
    if (Number.isFinite(data.zoom)) config.map.defaultZoom = data.zoom;
    if (data.timezone) config.map.timeZone = data.timezone;
    console.log('[Config] Map defaults loaded:', config.map.defaultCenter, 'zoom', config.map.defaultZoom);
  } catch (error) {
    console.error('Error fetching map configuration:', error);
  }
}

// Export the configuration immediately so synchronous consumers see it.
window.appConfig = config;

// configReady resolves once remote config (geocoding provider + map center) is
// applied. app.js awaits this before initializing the map to avoid races.
window.configReady = (async function () {
  await Promise.all([fetchGeocodingConfig(), fetchMapConfig()]);
  return config;
})();