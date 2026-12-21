-- Runs inside the temporary collection only. Wait for the frontend to finish
-- loading, then poll the scene instead of enabling a websocket before it is ready.
local obs = obslua
local home, name, duration
local phase = "waiting"
local ticks = 0

local function mark(value)
    phase = value
    local f = assert(io.open(home .. "/phase.tmp", "w"))
    f:write(value)
    f:close()
    os.rename(home .. "/phase.tmp", home .. "/phase")
end

local function check()
    ticks = ticks + 1
    local scene = obs.obs_frontend_get_current_scene()
    if scene == nil and phase == "waiting" and ticks < 150 then return end
    local current = scene and obs.obs_source_get_name(scene)
    if scene then obs.obs_source_release(scene) end
    if current ~= name or obs.obs_frontend_get_current_profile() ~= name
        or obs.obs_frontend_streaming_active() then
        mark("refused")
        obs.timer_remove(check)
        return
    end
    if phase == "waiting" then
        -- --startrecording runs on the frontend thread after initialization.
        if obs.obs_frontend_recording_active() then mark("recording") end
    elseif phase == "recording" then
        local f = io.open(home .. "/served", "r")
        if f then
            f:close()
            mark("playing")
            ticks = 0
        end
    elseif phase == "playing" and ticks >= duration * 10 then
        mark("stopping")
        obs.obs_frontend_recording_stop()
        obs.timer_remove(check)
    end
end

local function on_event(id)
    if id == obs.OBS_FRONTEND_EVENT_FINISHED_LOADING then
        obs.timer_add(check, 100)
    elseif id == obs.OBS_FRONTEND_EVENT_RECORDING_STOPPED then
        mark(phase == "stopping" and "done" or "refused")
    end
end

function script_load(settings)
    home = obs.obs_data_get_string(settings, "home")
    name = obs.obs_data_get_string(settings, "name")
    duration = obs.obs_data_get_int(settings, "duration")
    mark("waiting")
    obs.obs_frontend_add_event_callback(on_event)
end
