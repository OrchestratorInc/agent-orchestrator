Pod::Spec.new do |s|
  s.name           = 'AONotificationAnswers'
  s.version        = '1.0.0'
  s.summary        = 'Keeps the AO app awake until an answer given in a notification is sent'
  s.description    = s.summary
  s.license        = 'UNLICENSED'
  s.authors        = 'AO'
  s.homepage       = 'https://github.com/OrchestratorInc/agent-orchestrator'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }

  s.dependency 'ExpoModulesCore'
  s.dependency 'ExpoNotifications'

  s.static_framework = true
  s.source_files = "**/*.{h,m,swift}"
end
