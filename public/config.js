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
    liveStreamUrl: 'n/a', // not used anymore.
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
    police: [
      'TXDPS Tyler 1',
      'MCPD',
      'Police',
      'PGSO 1 Disp',
      'Gregg SO Disp 2',
      'TXDPS',
	  'PGPD'
    ],
    fire: [
      'MCFR',
      'Fire',
	  'RefuseCol',
	  'PGFD'
    ],
    // Audio path based classifications, use this if talkgroup name dont contain pd/fd etc will check audio file name.
    audioPaths: {
      police: ['Gladewater_PD'],
      fire: ['Gladewater_Fire']
    }
  },
  
  // Heatmap settings
  heatmap: {
    defaultIntensity: 5,
    radius: 25,
    blur: 19,
    maxZoom: 17
  },
  
  // UI text and labels
  ui: {
    appTitle: 'Scanner Map',
    toggleModeLabels: {
      day: 'Switch to Night Mode',
      night: 'Switch to Satellite Mode',
      satellite: 'Switch to Day Mode'
    },
    liveStreamButtonText: 'Listen Live'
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
  
  // Geocoding settings
  geocoding: {
    defaultArea: {
      lat: 39.078925, 
      lng: -76.933018
    },
    // Maximum results to show in dropdown
    maxResults: 5,
    // Minimum characters required to trigger search
    minQueryLength: 3,
    // Preferred geocoding provider (google, locationiq, or auto)
    preferredProvider: 'auto', // auto will use available providers
    // LocationIQ specific settings
    locationiq: {
      countrycodes: 'us', // Limit to US results (comma-separated for multiple countries)
      limit: 5, // Reduced maximum results for more focused results
      normalizecity: 1, // Normalize city names
      // Location bias settings (similar to Google's autocomplete bias)
      bias: {
        enabled: true, // Enable location bias
        lat: 39.078925, // Default latitude (same as defaultArea)
        lon: -76.933018, // Default longitude (same as defaultArea)
        bounded: 1, // Restrict results to a bounding box around the bias point (1 = true, 0 = false)
        radius: 25 // Reduced search radius in kilometers around the bias point for more local results
      },
      // Additional parameters for better geographical restriction
      tag: 'place:city,place:town,place:village,place:suburb,place:neighbourhood', // Restrict to populated places and neighborhoods
      importancesort: 1, // Sort by importance
      accept_language: 'en' // Prefer English results
    }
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